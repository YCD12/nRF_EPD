PROFILE_OUTPUT_DIR ?= _build_lite_420_bw
include $(PROJ_DIR)/config/profiles/lite-420-ssd1619.mk
PROFILE_CFLAGS += -DEPD_PROFILE_SSD1619_420_BW=1
