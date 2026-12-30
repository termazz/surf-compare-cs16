// unit.cpp - the sim's portability pieces on their own (tests/test_sim.py builds it natively and as WebAssembly and
// compares): prints one line per check; the Python test knows the expected values.
//   smath <f> <hex double ...>   correctly rounded function values (hex), for the test to compare with mpmath
//   cvt                          x86 float -> integer conversions of edge values
//   sort <n> <seed>              msvc_sort of n keys with many ties: the order of the payloads (a hash + the start)
#include <cinttypes>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include "x86_cvt.hpp"
#include "../third_party/msvc-stl/msvc_sort.hpp"

extern "C" double sm_sin(double), sm_cos(double), sm_atan(double), sm_atan2(double, double), sm_acos(double),
    sm_hypot(double, double);

struct E { double r; int id; friend bool operator<(const E& a, const E& b) { return a.r < b.r; } };

int main(int argc, char** argv) {
    if (argc >= 2 && !std::strcmp(argv[1], "smath")) {
        const char* f = argv[2];
        for (int i = 3; i < argc; i++) {
            double x = std::strtod(argv[i], nullptr), y = 0;
            if (!std::strcmp(f, "sin")) y = sm_sin(x);
            else if (!std::strcmp(f, "cos")) y = sm_cos(x);
            else if (!std::strcmp(f, "atan")) y = sm_atan(x);
            else if (!std::strcmp(f, "acos")) y = sm_acos(x);
            else if (!std::strcmp(f, "atan2")) { double x2 = std::strtod(argv[++i], nullptr); y = sm_atan2(x, x2); }
            else if (!std::strcmp(f, "hypot")) { double x2 = std::strtod(argv[++i], nullptr); y = sm_hypot(x, x2); }
            std::printf("%a\n", y);
        }
        return 0;
    }
    if (argc >= 2 && !std::strcmp(argv[1], "cvt")) {
        const double v[] = {-1.0, -0.5, -65536.0, -65537.0, 65535.9, 65536.0, 70000.0, 2147483647.9, 2147483648.0,
                            -2147483648.5, -2147483649.0, 1e300, -1e300, 0.0 / 0.0, 359.99};
        for (double x : v) std::printf("%d %u\n", x86cvt::s32(x), (unsigned)x86cvt::u16(x));
        std::printf("%u %u\n", (unsigned)x86cvt::u16(-1.0f), (unsigned)x86cvt::u16(70000));
        return 0;
    }
    if (argc >= 4 && !std::strcmp(argv[1], "sort")) {
        int n = std::atoi(argv[2]);
        uint64_t s = std::strtoull(argv[3], nullptr, 10) | 1;
        std::vector<E> v(n);
        for (int i = 0; i < n; i++) {
            s ^= s << 13; s ^= s >> 7; s ^= s << 17;
            v[i] = {double(s % 97) * 0.25, i};       // 97 distinct keys: every key ties with many others
        }
        msvc_sort(v.begin(), v.end());
        uint64_t h = 1469598103934665603ULL;
        bool sorted = true;
        for (int i = 0; i < n; i++) {
            h = (h ^ uint64_t(v[i].id)) * 1099511628211ULL;
            if (i && v[i].r < v[i - 1].r) sorted = false;
        }
        std::printf("%s %016" PRIx64 " %d %d %d\n", sorted ? "sorted" : "UNSORTED", h, v[0].id, v[1].id, v[2].id);
        return 0;
    }
    std::printf("usage: unit smath f x... | cvt | sort n seed\n");
    return 2;
}
