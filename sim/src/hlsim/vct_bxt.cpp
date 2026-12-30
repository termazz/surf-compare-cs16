// hlstrafe's vectorial compensation table (third_party vct.cpp, compiled here unmodified) built with the atan values a
// 32-bit build gets - BXT's DLL in the game. The table is sorted by each entry's offset from the 1/65536 grid, and two
// entries can tie exactly (directions a multiple of 45 deg apart); which one is picked then hangs on atan's last bit,
// where the 64-bit CRT differs from the 32-bit one on 14245 of the table's args (vct_atan32.h, made by
// vct_atan32_gen.cpp). Without it hlsim takes other keys than BXT at a ducked landing on surf_lostzone_2, then a
// 0.0001 u gap that grows.
// Kept 64-bit: a 32-bit hlsim matches too but runs ~6x slower per frame. HLSIM_VCT64=1 = the 64-bit CRT's own atan.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "vct_atan32.h"

static double atan_bxt32(double x) {
    struct Fix { uint64_t arg; int d; };
    static const std::vector<Fix> fixes = [] {
        std::vector<Fix> v;
        if (const char* e = std::getenv("HLSIM_VCT64"); e && *e == '1') return v;
        for (auto& f : vct_atan32_fix) {
            double a = static_cast<double>(f[0]) / f[1];
            uint64_t b;
            std::memcpy(&b, &a, 8);
            v.push_back({b, f[2]});
        }
        std::sort(v.begin(), v.end(), [](const Fix& l, const Fix& r) { return l.arg < r.arg; });
        return v;
    }();
    double r = std::atan(x);
    uint64_t b;
    std::memcpy(&b, &x, 8);
    auto it = std::lower_bound(fixes.begin(), fixes.end(), b, [](const Fix& f, uint64_t k) { return f.arg < k; });
    if (it != fixes.end() && it->arg == b) {
        uint64_t rb;
        std::memcpy(&rb, &r, 8);
        rb += static_cast<int64_t>(it->d);
        std::memcpy(&r, &rb, 8);
    }
    return r;
}

namespace std { using ::atan_bxt32; }   // vct.cpp calls std::atan: the name below becomes std::atan_bxt32
#define atan atan_bxt32
#include "../../third_party/hlstrafe/src/vct.cpp"
#undef atan
