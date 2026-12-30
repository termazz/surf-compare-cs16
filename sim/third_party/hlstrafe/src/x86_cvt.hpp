// x86_cvt.hpp (surf-compare addition, not upstream hlstrafe): float -> integer conversions with the results an x86
// build gets for EVERY value, also the ones C++ leaves undefined (negative -> unsigned, out of range, NaN).
// MSVC / gcc on x86 convert through cvttsd2si / cvttss2si (truncate to a 32-bit signed integer; out of range or NaN
// -> 0x80000000) and keep the low bits for a narrower type, so a negative yaw wraps (-1 -> 65535). WebAssembly's
// conversions saturate instead (-1 -> 0): hlstrafe's VCT search took yaw 0 for 359.8 there (surf_boreas_b3, frame
// 5267). hlstrafe's static_cast<uint16_t> / static_cast<int> of a float or double go through these.
#pragma once
#include <cstdint>
#include <type_traits>

namespace x86cvt {
template <class T> inline int32_t i32(T x) {
    if constexpr (std::is_floating_point_v<T>) {
        if (!(x > -2147483649.0 && x < 2147483648.0)) return INT32_MIN;   // also NaN: x86's "integer indefinite"
        return static_cast<int32_t>(x);                                   // in range: truncation, defined everywhere
    } else {
        return static_cast<int32_t>(x);
    }
}
template <class T> inline uint16_t u16(T x) {
    if constexpr (std::is_floating_point_v<T>) return static_cast<uint16_t>(static_cast<uint32_t>(i32(x)));
    else return static_cast<uint16_t>(x);
}
template <class T> inline int s32(T x) { return static_cast<int>(i32(x)); }
}  // namespace x86cvt
