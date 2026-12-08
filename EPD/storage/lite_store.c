#include "lite_store.h"
#include "resource_store.h"
#include <string.h>
#if LITE_STORE_TODO_FOOTER
#include "EPD_config.h"
#include "GUI.h"
#include <stddef.h>
#else
#include "todo_items.h"
#endif

#define MAGIC 0x314E544CUL /* LTN1: deliberately not FDS/ERS */
#define NONE 0xFFFFFFFFUL
#define HEAD 20U
#define ALIGN4(n) (((n) + 3U) & ~3U)
/* An earlier inline record could coincidentally start at the footer address. */
#define FOOTER_FLAG 1U
#define CALENDAR_BYTES ALIGN4(HEAD + LITE_CALENDAR_MAX)
#define CALENDAR_OFFSET (LITE_STORE_PAGE - CALENDAR_BYTES)
#define TODO_BYTES (LITE_STORE_TODO_FOOTER * ALIGN4(HEAD + LITE_TODO_MAX))
#define FOOTER_OFFSET (CALENDAR_OFFSET - TODO_BYTES)
#if LITE_STORE_TODO_FOOTER
/* Reserve room for the live settings if an older build fills the other page. */
#define CHECKPOINT_MAGIC 0x31504B43UL /* CKP1 */
#define CHECKPOINT_HEAD 16U
#define CHECKPOINT_UPDATE_FLAG 0xA5U
#define CHECKPOINT_BYTES (CHECKPOINT_HEAD + LITE_LEGACY_SNAPSHOT_BYTES + CALENDAR_BYTES)
#define CHECKPOINT_OFFSET (FOOTER_OFFSET - CHECKPOINT_BYTES)
/* Keep the existing checkpoint and TODO addresses for upgrades and rollback. */
#define ANNO_BYTES ALIGN4(HEAD + LITE_ANNO_MAX)
#define LOG_BYTES (CHECKPOINT_OFFSET - ANNO_BYTES)
enum { ANNO_FOOTER_SLOT = 2 };
typedef char lite_settings_fit[16U + LITE_LEGACY_SNAPSHOT_BYTES + 128U <= LOG_BYTES ? 1 : -1];
#else
#define ANNO_BYTES 0U
#define LOG_BYTES FOOTER_OFFSET
#endif
enum { IDLE, RESTORE_FOOTERS, ERASE, PAGE_HEADER, COPY, COPY_FOOTERS,
       RECORD, RECORD_COMMIT, PAGE_COMMIT, DONE, WRITE_CHECKPOINT, USE_CHECKPOINT, REJECT,
       CLEAR_CHECKPOINT_GAP, COMMIT_CHECKPOINT_GAP };
static const struct {
    uint16_t offset, capacity, backup_offset;
    uint8_t type;
} footer_slots[] = {
    {CALENDAR_OFFSET, LITE_CALENDAR_MAX, TODO_BYTES, LITE_CALENDAR_TYPE},
#if LITE_STORE_TODO_FOOTER
    {FOOTER_OFFSET, LITE_TODO_MAX, 0U, LITE_TODO_TYPE},
    {LOG_BYTES, LITE_ANNO_MAX, CALENDAR_BYTES + TODO_BYTES, LITE_ANNO_TYPE},
#endif
};
#define FOOTER_COUNT (sizeof(footer_slots) / sizeof(footer_slots[0]))
typedef struct {
    uint32_t latest;
    const uint32_t *source;
    uint16_t words, restore_at;
    bool inline_record;
} footer_state_t;
static footer_state_t footers[FOOTER_COUNT];
static uint32_t footer_backup[(CALENDAR_BYTES + TODO_BYTES + ANNO_BYTES) / 4U];
#if LITE_STORE_TODO_FOOTER
#define CONFIG_TYPE 1U
#define CONFIG_TODO_MODE_FLAG 1U
#define CONFIG_MODE_OFFSET offsetof(epd_config_t, display_mode)
static uint32_t config_copy[ALIGN4(HEAD + sizeof(epd_config_t)) / 4U];
static uint16_t checkpoint_target, checkpoint_words, checkpoint_gap_words;
#else
#define TODO_FLAGS_OFFSET (2U + TODO_ITEMS_HEADER_SIZE + 12U)
static uint8_t todo_payload[LITE_TODO_MAX];
static const uint8_t *todo_decoded_header;
static uint32_t todo_payload_crc;
#endif
static lite_store_io_t hw;
static uint32_t latest[LITE_LEGACY_TYPES];
static uint32_t staging[(HEAD + LITE_STORE_MAX) / 4U], page_header[4];
static const uint32_t committed = 0U;
static uint32_t active, tail, generation, dest, pos, pending_offset, seq;
static uint32_t result_crc;
static uint16_t pending_length;
static uint8_t phase, next_phase, copy_index, footer_cursor, pending_type;
static volatile bool waiting, event_ready, event_ok;
static bool compacting, result_ready, result_ok, append_blocked;
static bool stage_leased;
static const uint16_t max_length[LITE_LEGACY_TYPES] = {14, 5, 9, 748, 8
#if !LITE_STORE_TODO_FOOTER
    , LITE_ANNO_MAX, LITE_TODO_MAX
#endif
};

static uint32_t crc32(const void *data, unsigned n) {
    return ~resource_crc32(UINT32_MAX,data,n);
}
#if !LITE_STORE_TODO_FOOTER
static unsigned todo_count(const uint8_t *h) {
    const uint8_t *data=h+HEAD+2U;
    uint16_t len=resource_decode_u16(h+4);
    if (h[0]!=LITE_TODO_TYPE || len<2U+TODO_ITEMS_HEADER_SIZE+TODO_ITEMS_TIMING_TAIL_SIZE ||
        resource_decode_u32(data)!=TODO_ITEMS_MAGIC || data[4]!=TODO_ITEMS_TIMING_VERSION || data[5]!=TODO_ITEMS_RECORD_SIZE) return 0;
    unsigned count=resource_decode_u16(data+6);
    return count<=LITE_TODO_MAX_RECORDS &&
        2U+TODO_ITEMS_HEADER_SIZE+count*TODO_ITEMS_RECORD_SIZE+TODO_ITEMS_TIMING_TAIL_SIZE<=len ? count : 0U;
}
/* Old 4.2 renderers skip completed items. Remember which timed items were
 * made complete on disk so new firmware can restore the original flags. */
static uint8_t todo_completion_mask(const uint8_t *h) {
    unsigned count=todo_count(h);
    uint8_t mask=0;
    for (unsigned i=0; i<count; ++i) {
        if (h[HEAD+TODO_FLAGS_OFFSET+i*TODO_ITEMS_RECORD_SIZE]==0U) mask|=1U<<i;
    }
    return mask;
}
static void toggle_todo_completion(uint8_t *payload, uint8_t mask) {
    for (unsigned offset=TODO_FLAGS_OFFSET; mask; mask>>=1,offset+=TODO_ITEMS_RECORD_SIZE) {
        if (mask&1U) payload[offset]^=TODO_ITEM_COMPLETED;
    }
}
static void decode_todo(const uint8_t *h) {
    uint8_t mask=h[6];
    if (!mask || (mask>>todo_count(h))) return;
    uint16_t len=resource_decode_u16(h+4);
    memcpy(todo_payload,h+HEAD,len);
    toggle_todo_completion(todo_payload,mask);
    todo_decoded_header=h;
    todo_payload_crc=crc32(todo_payload,len);
}
#endif
static bool valid_page(uint32_t p) {
    const uint8_t *h = hw.memory + p;
    return resource_decode_u32(h)==MAGIC && resource_decode_u32(h+4)==1U && resource_decode_u32(h+12)==0U;
}
#if LITE_STORE_TODO_FOOTER
static uint32_t checkpoint_start(uint32_t page) {
    uint32_t offset=page+CHECKPOINT_OFFSET, end=page+FOOTER_OFFSET;
    /* A torn first snapshot can leave a cleared prefix before its replacement. */
    while (offset<end && !resource_decode_u32(hw.memory+offset)) offset+=4U;
    return offset;
}
static const uint8_t *checkpoint(uint32_t page) {
    uint32_t start=checkpoint_start(page), space=page+FOOTER_OFFSET-start;
    if (space<CHECKPOINT_HEAD) return NULL;
    const uint8_t *h=hw.memory+start;
    uint32_t len=resource_decode_u32(h+12);
    return resource_decode_u32(h)==CHECKPOINT_MAGIC && len<=space-CHECKPOINT_HEAD && !(len&3U) &&
        resource_decode_u32(h+4)==crc32(h+8,len+8U) ? h : NULL;
}
#endif
static uint32_t page_generation(uint32_t page) {
#if LITE_STORE_TODO_FOOTER
    const uint8_t *saved=checkpoint(page);
    if (saved) return resource_decode_u32(saved+8);
#endif
    return resource_decode_u32(hw.memory+page+8);
}
static int footer_slot(uint8_t type) {
    for (unsigned i=0; i<FOOTER_COUNT; ++i) {
        if (footer_slots[i].type==type) return (int)i;
    }
    return -1;
}
static uint32_t *backup_for(unsigned slot) {
    return footer_backup + footer_slots[slot].backup_offset / 4U;
}
static uint16_t record_limit(uint8_t type) {
    int slot=footer_slot(type);
    if (slot>=0) return footer_slots[slot].capacity;
    return type && type<=LITE_LEGACY_TYPES ? max_length[type-1] : 0U;
}
static bool valid_record(const uint8_t *h, uint16_t len, uint32_t space) {
    return h[1]==1 && ALIGN4(HEAD+len)<=space && resource_decode_u32(h+16)==0 &&
           resource_decode_u32(h+12)==crc32(h,12) && resource_decode_u32(h+8)==crc32(h+HEAD,len);
}
static uint32_t page_footer(uint32_t page, unsigned slot) {
    uint32_t offset=page+footer_slots[slot].offset;
    const uint8_t *h=hw.memory+offset;
    uint16_t len=resource_decode_u16(h+4);
    return h[0]==footer_slots[slot].type && h[6]==FOOTER_FLAG && len<=footer_slots[slot].capacity &&
           (h[0]!=LITE_CALENDAR_TYPE || len>=18U) &&
           valid_record(h,len,ALIGN4(HEAD+footer_slots[slot].capacity)) ? offset : NONE;
}
#if LITE_STORE_TODO_FOOTER
static uint32_t checkpoint_records(uint32_t page, const uint8_t *saved, uint32_t *records) {
    uint32_t offset=(uint32_t)(saved-hw.memory)+CHECKPOINT_HEAD;
    uint32_t snapshot_end=offset+resource_decode_u32(saved+12);
    uint32_t end=page+FOOTER_OFFSET;
    if (records) memset(records,0xFF,(LITE_LEGACY_TYPES+1U)*sizeof(*records));
    while (offset+4U<=end) {
        const uint8_t *h=hw.memory+offset;
        /* A fully cleared gap abandons a torn update after the immutable snapshot. */
        if (offset>=snapshot_end && !resource_decode_u32(h)) {
            offset+=4U;
            continue;
        }
        uint32_t record_end=offset<snapshot_end ? snapshot_end : end;
        if (record_end-offset<HEAD) break;
        uint8_t type=h[0];
        uint16_t len=resource_decode_u16(h+4), limit=record_limit(type);
        if ((!type || type>LITE_LEGACY_TYPES) && type!=LITE_CALENDAR_TYPE) break;
        if (offset>=snapshot_end && h[7]!=CHECKPOINT_UPDATE_FLAG) break;
        if (len>limit || !valid_record(h,len,record_end-offset)) break;
        if (records) records[type==LITE_CALENDAR_TYPE ? LITE_LEGACY_TYPES : type-1U]=offset;
        offset+=ALIGN4(HEAD+len);
    }
    return offset;
}
static bool same_setting(uint32_t a, uint32_t b) {
    if (a==b) return true;
    if (a==NONE || b==NONE) return false;
    const uint8_t *first=hw.memory+a, *second=hw.memory+b;
    return !memcmp(first+2,second+2,5) && resource_decode_u32(first+8)==resource_decode_u32(second+8);
}
/* A legacy build can append to the original page after a reset. Prefer that
 * page only if it still has all the captured settings and a newer record. */
static bool original_has_updates(uint32_t page, const uint8_t *saved) {
    uint32_t records[LITE_LEGACY_TYPES+1U];
    checkpoint_records(page,saved,records);
    bool updated=false;
    for (unsigned i=0;i<LITE_LEGACY_TYPES;++i) {
        if (same_setting(records[i],latest[i])) continue;
        if (latest[i]==NONE) return false;
        if (records[i]!=NONE && (int16_t)(resource_decode_u16(hw.memory+latest[i]+2)-
            resource_decode_u16(hw.memory+records[i]+2))<=0) return false;
        updated=true;
    }
    return updated;
}
#endif
static void scan(void) {
    memset(latest, 0xFF, sizeof(latest));
    for (unsigned i=0; i<FOOTER_COUNT; ++i) footers[i]=(footer_state_t){.latest=NONE};
    append_blocked=false;
#if !LITE_STORE_TODO_FOOTER
    todo_decoded_header=NULL;
#endif
    tail=active==NONE ? 16U : active+16U;
    if (active == NONE) return;
    /* Older firmware can use the full page. Read its records before enforcing
     * the footer boundary on our next write. */
    uint32_t end=active+LITE_STORE_PAGE;
#if LITE_STORE_TODO_FOOTER
    const uint8_t *saved=checkpoint(active);
    if (saved) {
        tail=(uint32_t)(saved-hw.memory)+CHECKPOINT_HEAD;
        end=checkpoint_records(active,saved,NULL);
        append_blocked=true;
    }
#endif
    for (unsigned i=0; i<FOOTER_COUNT; ++i) {
#if LITE_STORE_TODO_FOOTER
        if (saved && footer_slots[i].type==LITE_CALENDAR_TYPE) continue;
#endif
        footers[i].latest=page_footer(active,i);
#if LITE_STORE_TODO_FOOTER
        if (saved && footer_slots[i].type==LITE_ANNO_TYPE) continue;
#endif
        if (footers[i].latest<end) end=footers[i].latest;
    }
    while (tail + HEAD <= end) {
        const uint8_t *h = hw.memory + tail;
        uint32_t first=resource_decode_u32(h);
#if LITE_STORE_TODO_FOOTER
        if (saved && !first) { tail+=4U; continue; }
#endif
        if (first==NONE) {
            /* Erased first word alone does not prove a reusable tail after a
             * torn program. Any programmed byte forces safe compaction. */
            for (uint32_t i=tail; i<end; ++i)
                if (hw.memory[i]!=0xFFU) { append_blocked=true; break; }
            break;
        }
        uint16_t len = resource_decode_u16(h+4);
        uint16_t limit=record_limit(h[0]);
        if (!limit || len>limit || !valid_record(h,len,end-tail)) {
            append_blocked=true; break;
        }
        int slot=footer_slot(h[0]);
        if (slot>=0) {
            footer_state_t *state=&footers[slot];
            if (state->latest==NONE || state->inline_record) {
                state->latest=tail;
                state->inline_record=true;
            }
        } else latest[h[0]-1]=tail;
        tail+=ALIGN4(HEAD+len);
    }
    /* Old firmware's first compaction preserves the source page. */
    uint32_t other=active^LITE_STORE_PAGE;
    if (valid_page(other)) {
        for (unsigned i=0; i<FOOTER_COUNT; ++i) {
            if (footers[i].latest==NONE) footers[i].latest=page_footer(other,i);
        }
    }
#if !LITE_STORE_TODO_FOOTER
    if (latest[LITE_TODO_TYPE-1U]!=NONE) decode_todo(hw.memory+latest[LITE_TODO_TYPE-1U]);
#endif
}
void lite_store_init(const lite_store_io_t *io) {
    hw=*io; phase=IDLE; waiting=event_ready=result_ready=stage_leased=false;
    bool a=valid_page(0), b=valid_page(LITE_STORE_PAGE);
    active = a ? 0U : (b ? LITE_STORE_PAGE : NONE);
    if (a && b && (int32_t)(page_generation(LITE_STORE_PAGE)-page_generation(0))>0)
        active=LITE_STORE_PAGE;
    generation=active==NONE ? 0 : page_generation(active);
#if LITE_STORE_TODO_FOOTER
    if (a && b) {
        uint32_t snapshot=active, original=active^LITE_STORE_PAGE;
        const uint8_t *saved=checkpoint(snapshot);
        uint32_t original_generation=resource_decode_u32(hw.memory+original+8);
        if (saved && !checkpoint(original) && generation==original_generation+1U) {
            active=original;
            scan();
            if (original_has_updates(snapshot,saved)) {
                generation=original_generation;
                return;
            }
            active=snapshot;
        }
    }
#endif
    scan();
}
#if LITE_STORE_TODO_FOOTER
static bool raw_todo_config(const uint8_t *h) {
    return h[0]==CONFIG_TYPE && resource_decode_u16(h+4)==sizeof(epd_config_t) && h[HEAD+CONFIG_MODE_OFFSET]==MODE_TODO;
}
static bool config_needs_migration(void) {
    return latest[CONFIG_TYPE-1U]!=NONE && raw_todo_config(hw.memory+latest[CONFIG_TYPE-1U]);
}
/* The legacy scanner validates both CRCs but ignores the ordinary header flags.
 * An older 7.5 build reads calendar mode and keeps the rest of the config. */
static void encode_todo_config(uint32_t *record) {
    uint8_t *h=(uint8_t *)record;
    h[6]=CONFIG_TODO_MODE_FLAG;
    h[HEAD+CONFIG_MODE_OFFSET]=MODE_CALENDAR;
    record[2]=crc32(h+HEAD,sizeof(epd_config_t));
    record[3]=crc32(h,12U);
}
#endif
bool lite_store_migrate(void) {
#if LITE_STORE_TODO_FOOTER
    if (config_needs_migration()) {
        const uint8_t *h=hw.memory+latest[CONFIG_TYPE-1U];
        return lite_store_write(CONFIG_TYPE,h+HEAD,sizeof(epd_config_t));
    }
#else
    if (latest[LITE_TODO_TYPE-1U]!=NONE) {
        const uint8_t *h=hw.memory+latest[LITE_TODO_TYPE-1U];
        if (!h[6] && todo_completion_mask(h)) return lite_store_write(LITE_TODO_TYPE,h+HEAD,resource_decode_u16(h+4));
    }
#endif
    for (unsigned i=0; i<FOOTER_COUNT; ++i) {
        if (footers[i].inline_record) {
            const uint8_t *h=hw.memory+footers[i].latest;
            return lite_store_write(footer_slots[i].type,h+HEAD,resource_decode_u16(h+4));
        }
    }
    return false;
}
static uint32_t record_offset(uint8_t type) {
    int slot=footer_slot(type);
    if (slot>=0) return footers[slot].latest;
    return type && type<=LITE_LEGACY_TYPES ? latest[type-1] : NONE;
}
static const uint8_t *record_header(uint8_t type) {
    int slot=footer_slot(type);
    if (slot>=0 && footers[slot].source==backup_for((unsigned)slot))
        return (const uint8_t *)footers[slot].source;
    uint32_t offset=record_offset(type);
    return offset==NONE ? NULL : hw.memory+offset;
}
static const uint8_t *record_payload(const uint8_t *h, uint16_t *len, uint32_t *rev, uint32_t *crc) {
    if(len) *len=resource_decode_u16(h+4);
    if(rev) *rev=resource_decode_u16(h+2);
#if !LITE_STORE_TODO_FOOTER
    if (h==todo_decoded_header) {
        if (crc) *crc=todo_payload_crc;
        return todo_payload;
    }
#endif
    if(crc) *crc=resource_decode_u32(h+8);
    return h+HEAD;
}
bool lite_store_read(uint8_t type, void *data, uint16_t cap,
                     uint16_t *len, uint32_t *rev, uint32_t *crc) {
    const uint8_t *h=record_header(type);
    if(!h) return false;
    uint16_t n=resource_decode_u16(h+4);
    if (n>cap || (n && !data)) return false;
    const uint8_t *payload=record_payload(h,len,rev,crc);
    if(n) memcpy(data,payload,n);
#if LITE_STORE_TODO_FOOTER
    if (type==CONFIG_TYPE && n==sizeof(epd_config_t) && h[6]==CONFIG_TODO_MODE_FLAG &&
        h[HEAD+CONFIG_MODE_OFFSET]==MODE_CALENDAR) {
        ((uint8_t *)data)[CONFIG_MODE_OFFSET]=MODE_TODO;
        if (crc) *crc=crc32(data,n);
    }
#endif
    return true; /* zero length is a committed tombstone */
}
const uint8_t *lite_store_view(uint8_t type, uint16_t *len, uint32_t *rev, uint32_t *crc) {
    const uint8_t *h=record_header(type);
    return h ? record_payload(h,len,rev,crc) : NULL;
}
uint8_t *lite_store_stage_acquire(void) {
    if(phase!=IDLE || stage_leased || result_ready) return NULL;
    stage_leased=true;
    return (uint8_t *)staging+HEAD;
}
void lite_store_stage_release(void) { stage_leased=false; }
bool lite_store_busy(void) { return phase!=IDLE || stage_leased; }
static bool can_program(uint32_t target, const uint32_t *data, unsigned words) {
    const uint32_t *existing=(const uint32_t *)(hw.memory+target);
    for (unsigned i=0; i<words; ++i) {
        if ((existing[i]&data[i])!=data[i]) return false;
    }
    return true;
}
static bool prepare_footer_copies(void) {
#if LITE_STORE_TODO_FOOTER
    /* A recovered TODO record must not occupy the annotation footer. */
    uint32_t todo_restore_end=active+(footers[ANNO_FOOTER_SLOT].latest==NONE ? CALENDAR_OFFSET : LOG_BYTES);
#endif
    for (unsigned i=0; i<FOOTER_COUNT; ++i) {
        footer_state_t *state=&footers[i];
        if (state->latest==NONE) continue;
        const uint8_t *h=hw.memory+state->latest;
        state->source=(const uint32_t *)h;
        state->words=ALIGN4(HEAD+resource_decode_u16(h+4))/4U;
        bool on_destination=state->latest==dest+footer_slots[i].offset;
        if (state->inline_record || on_destination) {
            uint32_t *backup=backup_for(i);
            memcpy(backup,h,state->words*4U);
            state->source=backup;
            if (state->inline_record) {
                uint8_t *header=(uint8_t *)backup;
                header[6]=FOOTER_FLAG;
                backup[3]=crc32(header,12U);
            }
        }
        /* Re-home records recovered after rollback before erasing their page.
         * An old build may already have written its log into this slot. */
        uint32_t target=active+footer_slots[i].offset;
        if (on_destination) {
            bool free_slot=tail<=target;
#if LITE_STORE_TODO_FOOTER
            if (!free_slot && footer_slots[i].type==LITE_ANNO_TYPE)
                free_slot=checkpoint(active)!=NULL;
#endif
            if (free_slot && can_program(target,state->source,state->words)) {
                state->restore_at=(uint16_t)target;
            }
#if LITE_STORE_TODO_FOOTER
            else if (footer_slots[i].type==LITE_TODO_TYPE && tail+state->words*4U<=todo_restore_end &&
                     can_program(tail,state->source,state->words)) {
                state->restore_at=(uint16_t)tail;
            } else return false;
#endif
        }
    }
    return true;
}
#if LITE_STORE_TODO_FOOTER
static bool prepare_checkpoint(void) {
    /* The destination holds the only personal record copy. Commit the active page's
     * settings alongside it before switching which page will be erased. */
    uint8_t *snapshot=(uint8_t *)footer_backup;
    const uint8_t *saved=checkpoint(dest);
    uint32_t records[LITE_LEGACY_TYPES+1U];
    uint32_t target=checkpoint_start(dest);
    uint32_t end=dest+FOOTER_OFFSET;
    unsigned size=CHECKPOINT_HEAD;
    for (unsigned i=0; i<FOOTER_COUNT; ++i) footers[i].source=NULL;
    if (saved) {
        if (resource_decode_u32(saved+8)!=generation+1U) return false;
        target=checkpoint_records(dest,saved,records);
        size=0;
    }
    for (unsigned i=0; i<=LITE_LEGACY_TYPES; ++i) {
        uint32_t offset=i<LITE_LEGACY_TYPES ? latest[i] : footers[0].latest;
        if (offset==NONE || (saved && same_setting(records[i],offset))) continue;
        const uint8_t *h=hw.memory+offset;
        unsigned bytes=ALIGN4(HEAD+resource_decode_u16(h+4));
        if (target+size+bytes>end) return false;
        memcpy(snapshot+size,h,bytes);
        if (saved) {
            uint8_t *record=snapshot+size;
            record[7]=CHECKPOINT_UPDATE_FLAG;
            ((uint32_t *)record)[3]=crc32(record,12U);
        }
        size+=bytes;
    }
    if (!saved) {
        footer_backup[0]=CHECKPOINT_MAGIC;
        footer_backup[2]=generation+1U;
        footer_backup[3]=size-CHECKPOINT_HEAD;
        footer_backup[1]=crc32(snapshot+8,size-8U);
    }
    if (!size || target+size>end) return false;
    checkpoint_target=(uint16_t)target;
    checkpoint_words=(uint16_t)(size/4U);
    phase=WRITE_CHECKPOINT;
    if (!can_program(target,footer_backup,checkpoint_words)) {
        uint32_t gap_end=end;
        while (gap_end>target && resource_decode_u32(hw.memory+gap_end-4U)==NONE) gap_end-=4U;
        if (gap_end+size>end) return false;

        /* Keep the first torn word in place until the rest is all zero. A
         * reset during cleanup must stop at that word and retry the same gap. */
        checkpoint_gap_words=(uint16_t)((gap_end-target)/4U);
        memset(footer_backup+checkpoint_words,0,(gap_end-target)-4U);
        phase=checkpoint_gap_words>1U ? CLEAR_CHECKPOINT_GAP : COMMIT_CHECKPOINT_GAP;
    }
    return true;
}
#endif
static void begin_compaction(void) {
    dest=active==0 ? LITE_STORE_PAGE : 0;
    pos=dest+16; copy_index=footer_cursor=0;
    page_header[0]=MAGIC; page_header[1]=1; page_header[2]=generation+1; page_header[3]=NONE;
    phase=RESTORE_FOOTERS;
#if LITE_STORE_TODO_FOOTER
    if (!prepare_footer_copies() && !prepare_checkpoint()) phase=REJECT;
#else
    (void)prepare_footer_copies();
#endif
}
bool lite_store_write(uint8_t type, const void *data, uint16_t len) {
    bool leased=stage_leased && data==(uint8_t *)staging+HEAD;
    uint16_t limit=record_limit(type);
    if (phase!=IDLE || (stage_leased && !leased) || result_ready || !limit || len>limit ||
        (type==LITE_CALENDAR_TYPE && len<18U) || (len && !data)) return false;
    uint32_t previous=record_offset(type);
    seq=previous==NONE ? 1U : (uint16_t)(resource_decode_u16(hw.memory+previous+2)+1U);
    if(!leased) memset(staging,0xFF,sizeof(staging));
    else {
        memset(staging,0xFF,HEAD);
        memset((uint8_t *)staging+HEAD+len,0xFF,sizeof(staging)-HEAD-len);
    }
    int slot=footer_slot(type);
    uint8_t *h=(uint8_t *)staging;
    h[0]=type; h[1]=1; h[2]=(uint8_t)seq; h[3]=(uint8_t)(seq>>8);
    h[4]=(uint8_t)len; h[5]=(uint8_t)(len>>8);
    h[6]=slot>=0 ? FOOTER_FLAG : 0U; h[7]=0;
    if(len && !leased) memcpy(h+HEAD,data,len);
    result_crc=crc32(h+HEAD,len); staging[2]=result_crc;
#if LITE_STORE_TODO_FOOTER
    if (raw_todo_config(h)) encode_todo_config(staging);
    else
#else
    uint8_t mask=todo_completion_mask(h);
    if (mask) {
        h[6]=mask;
        toggle_todo_completion(h+HEAD,mask);
        staging[2]=crc32(h+HEAD,len);
    }
#endif
        staging[3]=crc32(h,12U);
    stage_leased=false;
    pending_type=type; pending_length=len;
    compacting=active==NONE || slot>=0 || append_blocked || tail+ALIGN4(HEAD+len)>active+LOG_BYTES;
    for (unsigned i=0; i<FOOTER_COUNT; ++i) compacting|=footers[i].inline_record;
#if LITE_STORE_TODO_FOOTER
    compacting|=config_needs_migration();
#endif
    if (compacting) begin_compaction();
    else { dest=active; pos=tail; phase=RECORD; }
    return true;
}
void lite_store_event(bool success) {
    if (waiting) { event_ok=success; event_ready=true; }
}
static void fail(void) { waiting=false; result_ok=false; result_ready=true; phase=IDLE; scan(); }
static void submit(unsigned status, uint8_t next) {
    if(status==0) { next_phase=next; }
    else { waiting=false; if(status!=1) fail(); }
}
void lite_store_process(void) {
    if (waiting) {
        if(!event_ready) return;
        waiting=false; event_ready=false;
        if(!event_ok) { fail(); return; }
        phase=next_phase;
    }
    if(phase==IDLE) return;
#if LITE_STORE_TODO_FOOTER
    if (phase==USE_CHECKPOINT) {
        const uint8_t *saved=checkpoint(dest);
        if (!saved || memcmp(hw.memory+checkpoint_target,footer_backup,checkpoint_words*4U) ||
            checkpoint_records(dest,saved,NULL)!=checkpoint_target+checkpoint_words*4U) {
            fail(); return;
        }
        active=dest; generation=resource_decode_u32(saved+8);
        scan(); begin_compaction();
    }
    if (phase==REJECT) { fail(); return; }
#endif
    if(phase==COPY) {
        while(copy_index<LITE_LEGACY_TYPES &&
              (copy_index+1==pending_type || latest[copy_index]==NONE)) ++copy_index;
        if(copy_index==LITE_LEGACY_TYPES) phase=COPY_FOOTERS;
    }
    if(phase==RESTORE_FOOTERS || phase==COPY_FOOTERS) {
        bool restoring=phase==RESTORE_FOOTERS;
        while(footer_cursor<FOOTER_COUNT) {
            const footer_state_t *state=&footers[footer_cursor];
            if (restoring ? state->restore_at!=0U : (state->words && footer_slots[footer_cursor].type!=pending_type)) break;
            ++footer_cursor;
        }
        if(footer_cursor==FOOTER_COUNT) {
            footer_cursor=0;
            phase=restoring ? ERASE : RECORD;
        }
    }
    if(phase==DONE) {
        if(compacting) { active=dest; ++generation; }
        scan(); phase=IDLE; result_ok=true; result_ready=true; return;
    }
    event_ready=false; waiting=true;
    switch(phase) {
#if LITE_STORE_TODO_FOOTER
    case CLEAR_CHECKPOINT_GAP:
        submit(hw.write(checkpoint_target+4U,footer_backup+checkpoint_words,checkpoint_gap_words-1U),
               COMMIT_CHECKPOINT_GAP);
        break;
    case COMMIT_CHECKPOINT_GAP: {
        if (memcmp(hw.memory+checkpoint_target+4U,footer_backup+checkpoint_words,
                   (checkpoint_gap_words-1U)*4U)) {
            fail(); break;
        }
        unsigned status=hw.write(checkpoint_target,&committed,1U);
        submit(status,WRITE_CHECKPOINT);
        if (status==0U) checkpoint_target+=(uint16_t)(checkpoint_gap_words*4U);
        break;
    }
    case WRITE_CHECKPOINT:
        submit(hw.write(checkpoint_target,footer_backup,checkpoint_words),USE_CHECKPOINT);
        break;
#endif
    case RESTORE_FOOTERS:
    case COPY_FOOTERS: {
        const footer_state_t *state=&footers[footer_cursor];
        uint32_t target=phase==RESTORE_FOOTERS ? state->restore_at : dest+footer_slots[footer_cursor].offset;
        unsigned r=hw.write(target,state->source,state->words);
        submit(r,phase);
        if (r==0) ++footer_cursor;
        break;
    }
    case ERASE: submit(hw.erase(dest/LITE_STORE_PAGE),PAGE_HEADER); break;
    case PAGE_HEADER: submit(hw.write(dest,page_header,4),COPY); break;
    case COPY: {
        uint32_t from=latest[copy_index], bytes=ALIGN4(HEAD+resource_decode_u16(hw.memory+from+4));
        uint32_t pending_bytes=footer_slot(pending_type)>=0 ? 0U : ALIGN4(HEAD+pending_length);
        if(pos+bytes+pending_bytes>dest+LOG_BYTES) { fail(); break; }
        const uint32_t *source=(const uint32_t *)(hw.memory+from);
#if LITE_STORE_TODO_FOOTER
        if (copy_index==CONFIG_TYPE-1U && raw_todo_config(hw.memory+from)) {
            memcpy(config_copy,source,bytes);
            encode_todo_config(config_copy);
            source=config_copy;
        }
#endif
        unsigned r=hw.write(pos,source,bytes/4);
        submit(r,COPY);
        if(r==0) { pos+=bytes; ++copy_index; }
        break;
    }
    case RECORD: {
        int slot=footer_slot(pending_type);
        pending_offset=slot>=0 ? dest+footer_slots[slot].offset : pos;
        submit(hw.write(pending_offset,staging,ALIGN4(HEAD+pending_length)/4),RECORD_COMMIT); break;
    }
    case RECORD_COMMIT:
        submit(hw.write(pending_offset+16,&committed,1),compacting?PAGE_COMMIT:DONE); break;
    case PAGE_COMMIT: submit(hw.write(dest+12,&committed,1),DONE); break;
    default: fail(); break;
    }
}
bool lite_store_take_result(uint8_t *type, bool *ok, uint32_t *revision, uint32_t *crc) {
    if(!result_ready) return false;
    if(type) *type=pending_type;
    if(ok) *ok=result_ok;
    if(revision) *revision=seq;
    if(crc) *crc=result_crc;
    result_ready=false; return true;
}
