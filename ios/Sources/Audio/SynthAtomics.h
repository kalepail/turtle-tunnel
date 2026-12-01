#ifndef TERRAPIN_SYNTH_ATOMICS_H
#define TERRAPIN_SYNTH_ATOMICS_H

#include <stdint.h>

static inline uint32_t tt_atomic_load_u32_acquire(const uint32_t *ptr) {
    return __atomic_load_n(ptr, __ATOMIC_ACQUIRE);
}

static inline void tt_atomic_store_u32_release(uint32_t *ptr, uint32_t val) {
    __atomic_store_n(ptr, val, __ATOMIC_RELEASE);
}

static inline uint32_t tt_atomic_load_u32_relaxed(const uint32_t *ptr) {
    return __atomic_load_n(ptr, __ATOMIC_RELAXED);
}

static inline int32_t tt_atomic_load_i32_relaxed(const int32_t *ptr) {
    return __atomic_load_n(ptr, __ATOMIC_RELAXED);
}

static inline void tt_atomic_store_i32_relaxed(int32_t *ptr, int32_t val) {
    __atomic_store_n(ptr, val, __ATOMIC_RELAXED);
}

#endif
