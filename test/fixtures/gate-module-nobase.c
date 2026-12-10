// gate-module.c without sb_baseline_v1: a runtime from before storage S12. The host must refuse capture with the owner lock for it (test/storage-s3-smoke.ts).
#define NO_BASELINE 1
#include "gate-module.c"
