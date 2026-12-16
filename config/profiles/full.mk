# Full profile: clock/todo/annotations UI + external Flash resource backend.
# Keep the historical output directory so build.bat / Keil post-build paths and
# release scripts stay valid until the P6 publish-flow migration.
PROFILE_OUTPUT_DIR ?= _build
PROFILE_CFLAGS += -DEPD_PROFILE_FULL=1
# Size-tuned for the production image with ARM GCC 9.3 and LTO.
PROFILE_OPT += -fno-inline-small-functions -fno-tree-dominator-opts -fno-schedule-insns2 -fno-guess-branch-probability
PROFILE_OPT += -fno-early-inlining -fno-forward-propagate -fno-if-conversion -fno-tree-tail-merge
# Keep repeated address expressions small in the Full scene renderer on GCC 9.3.
PROFILE_GUI_CFLAGS += -fno-tree-forwprop -fno-gcse -fno-schedule-insns2 -fno-reorder-blocks

# Full keeps the original model registry and external-storage sources.
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/driver/epd_models.c
