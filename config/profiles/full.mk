# Full profile: clock/todo/annotations UI + external Flash resource backend.
# Keep the historical output directory so build.bat / Keil post-build paths and
# release scripts stay valid until the P6 publish-flow migration.
PROFILE_OUTPUT_DIR ?= _build
PROFILE_CFLAGS += -DEPD_PROFILE_FULL=1
# Size-tuned for the production image with ARM GCC 9.3 and LTO.
PROFILE_OPT += -fno-inline-small-functions -fno-tree-dominator-opts -fno-schedule-insns2 -fno-guess-branch-probability
PROFILE_OPT += -fno-early-inlining -fno-forward-propagate -fno-if-conversion -fno-tree-tail-merge
# Share the library copy routine on ARM GCC 9.3. Explicit __builtin_memcpy
# loads/stores in the unaligned resource codecs still inline.
PROFILE_OPT += -fno-builtin-memcpy
# GCC 9.3 emits smaller Thumb loops when it can recompute invariant expressions.
PROFILE_OPT += -fno-move-loop-invariants -fno-tree-loop-im
# Keep repeated address expressions small in the Full scene renderer on GCC 9.3.
PROFILE_GUI_CFLAGS += -fno-tree-forwprop -fno-gcse -fno-schedule-insns2 -fno-reorder-blocks
# Re-enable these passes locally for the shared drawing paths in GUI.c.
PROFILE_GUI_CFLAGS += -ftree-tail-merge -fmove-loop-invariants -finline-small-functions

# Limit loop transformations to reduce Full scene code size under LTO.
PROFILE_GUI_CFLAGS += -fno-tree-loop-optimize

# ARM GCC 9.3 with LTO emits shorter Thumb branches and address calculations
# for these modules. Keep the SDK and Lite profiles on their original passes.
PROFILE_MAIN_CFLAGS += -fno-reorder-blocks -ftree-dominator-opts
PROFILE_STORAGE_CFLAGS += -fno-reorder-blocks
PROFILE_GFX_CFLAGS += -fno-tree-forwprop

# Full keeps the original model registry and external-storage sources.
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/driver/epd_models.c
