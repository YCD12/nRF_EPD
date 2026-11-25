# Full profile: clock/todo/annotations UI + external Flash resource backend.
# Keep the historical output directory so build.bat / Keil post-build paths and
# release scripts stay valid until the P6 publish-flow migration.
PROFILE_OUTPUT_DIR ?= _build
PROFILE_CFLAGS += -DEPD_PROFILE_FULL=1
PROFILE_OPT += -fno-inline-small-functions

# Full keeps the original model registry and external-storage sources.
PROFILE_SRC_FILES += $(PROJ_DIR)/EPD/driver/epd_models.c
