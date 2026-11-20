#include "calendar_annotations.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    const uint8_t *blob;
    assert(calendar_annotations_blob(&blob)==16);
    const uint8_t expected[16]={'A','N','N','O',1,16,0,0};
    assert(!memcmp(blob,expected,16));
    for(unsigned mtu=6;mtu<=244;mtu++) {
        uint8_t output[244], assembled[16]={0};unsigned offset=0;
        while(offset<16) {
            unsigned n=calendar_annotations_notify_chunk(offset,output,mtu);
            assert(n>5 && n<=mtu && output[0]==0xA2 && output[1]==offset && !output[2]);
            assert(output[3]==16 && !output[4]);
            memcpy(assembled+offset,output+5,n-5);offset+=n-5;
        }
        assert(!memcmp(assembled,expected,16));
        assert(!calendar_annotations_notify_chunk(offset,output,mtu));
    }
    calendar_annotation_t a;memset(&a,0xAA,sizeof(a));
    assert(!calendar_annotations_get(2027,1,1,&a) && !a.label[0]);
    assert(!calendar_annotations_rx_active());
    puts("PASS: lite legacy GET emits valid empty ANNO stream at every packet size, without storage");
}
