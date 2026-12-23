# Lite profile: calendar, image and fullscreen TODO; data on internal Flash.
# Output is isolated from the full build; build_lite.bat/.sh wraps this profile.
PROFILE_OUTPUT_DIR ?= _build_lite
PROFILE_CFLAGS += -DEPD_PROFILE_LITE=1
# Save Flash without -fipa-pta, which cannot see output writes in SoftDevice SVC stubs.
PROFILE_OPT += -fno-inline-small-functions -fno-tree-dominator-opts -fno-schedule-insns2 -fno-guess-branch-probability
PROFILE_OPT += -fno-early-inlining -fno-forward-propagate -fno-reorder-blocks -fno-if-conversion
# Match Full's shared memcpy and smaller Thumb loop bodies on ARM GCC 9.3.
PROFILE_OPT += -fno-builtin-memcpy -fno-move-loop-invariants -fno-tree-loop-im -fno-tree-tail-merge

# ARM GCC 9.3 LTO size tuning for the drawing primitives on both panels.
PROFILE_GFX_CFLAGS += -fno-tree-forwprop
# The 400x300 renderer does not benefit from the 800x480 scene options.
ifeq ($(PROFILE),lite)
PROFILE_GUI_CFLAGS += -fno-tree-sink -ftree-tail-merge -finline-small-functions -fmove-loop-invariants
endif

# P1 scaffold: the model registry is profile-conditioned inside epd_models.c.
# Sources that become exclusive to full (external Flash/resource/animation
# modules) will move to full.mk as the §5.1 split lands; lite then selects its
# own replaceable backends here only.
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/driver/epd_models.c
GUI_USE_EXTERNAL_FONTS := 0
GUI_INCLUDE_INTERNAL_FONTS := 1
PROFILE_EXCLUDE_SRC_FILES += \
  $(PROJ_DIR)/GUI/calendar_annotations.c \
  $(PROJ_DIR)/EPD/app/calendar_annotations_store.c \
  $(PROJ_DIR)/GUI/todo_items.c \
  $(PROJ_DIR)/EPD/app/epd_clock_refresh.c \
  $(PROJ_DIR)/EPD/board/EPD_config.c \
  $(PROJ_DIR)/EPD/hal/fm25q04b.c \
  $(PROJ_DIR)/EPD/storage/resource_store.c \
  $(PROJ_DIR)/EPD/storage/resource_crc_flash.c \
  $(PROJ_DIR)/EPD/storage/font_store.c \
  $(PROJ_DIR)/EPD/service/resource_protocol.c \
  $(PROJ_DIR)/GUI/ui_resources.c
PROFILE_SRC_FILES += \
  $(PROJ_DIR)/GUI/calendar_annotations_lite.c \
  $(PROJ_DIR)/EPD/board/EPD_config_lite.c \
  $(PROJ_DIR)/EPD/storage/lite_store.c \
  $(PROJ_DIR)/EPD/storage/lite_nvm.c \
  $(PROJ_DIR)/EPD/storage/resource_store_lite.c \
  $(PROJ_DIR)/EPD/service/resource_protocol_lite.c \
  $(PROJ_DIR)/GUI/ui_resources_lite.c \
  $(PROJ_DIR)/GUI/builtin_calendar_resources.c

PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/app/lite_time.c
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/app/lite_broadcast.c
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/app/lite_holiday.c
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/service/lite_holiday_transfer.c
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/app/lite_personal.c
