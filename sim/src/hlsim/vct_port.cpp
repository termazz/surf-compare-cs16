// vct_port.cpp - the non-MSVC builds compile src/hlsim/vct_bxt.cpp through this file: vct.cpp's std::sort becomes
// MSVC's own sort (third_party/msvc-stl/msvc_sort.hpp says why), so the table's ties end in BXT's order.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <array>
#include <mutex>
#include <vector>
#include "hlstrafe.hpp"               // every header vct.cpp pulls in, before sort is renamed
#include "util.hpp"
#include "vct.hpp"
#include "../../third_party/msvc-stl/msvc_sort.hpp"
namespace std { using ::msvc_sort; }
#define sort msvc_sort
#include "vct_bxt.cpp"
#undef sort
