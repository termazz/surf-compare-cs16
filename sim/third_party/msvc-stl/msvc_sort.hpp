// msvc_sort.hpp - std::sort exactly as the Microsoft C++ Standard Library does it (introsort: insertion sort up to 32
// elements, Tukey's ninther pivot, fat partition, heap sort past 1.5 log2(N) divisions), so a range with equal keys
// ends in the same order as in an MSVC build.
//
// Why: hlstrafe's vectorial compensation table (third_party/hlstrafe/src/vct.cpp) is sorted with std::sort by a key
// that ties exactly between some entries, and the entry BXT picks at a tie is the one MSVC's sort left first. libc++
// (WebAssembly) and libstdc++ leave ties in other orders: the WebAssembly build took other keys than the game at
// surf_boreas_b3 frame 5267.
//
// Transcribed from microsoft/STL (commit 7581ffdf333eb8d85f5daf254687a0cc332f9336), stl/inc/algorithm
// (_Insertion_sort_unchecked, _Med3_unchecked, _Guess_median_unchecked, _Partition_by_pivot_unchecked,
// _Partition_by_median_guess_unchecked, _Sort_unchecked, _Sort_heap_unchecked) and stl/inc/__msvc_heap_algorithms.hpp
// (_Push_heap_by_index, _Pop_heap_hole_by_index, _Pop_heap_unchecked, _Make_heap_unchecked).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception (LICENSE.txt here).
// Only the operator< form, for random-access iterators.
#pragma once
#include <cstddef>
#include <iterator>
#include <utility>

namespace msvc_stl {

template <class It> using diff_t = typename std::iterator_traits<It>::difference_type;
template <class It> using val_t = typename std::iterator_traits<It>::value_type;
constexpr int ISORT_MAX = 32;

template <class It> It insertion_sort(const It first, const It last) {
    if (first != last) {
        for (It mid = first; ++mid != last;) {
            It hole = mid;
            val_t<It> val(std::move(*mid));
            if (val < *first) {
                std::move_backward(first, mid, ++hole);
                *first = std::move(val);
            } else {
                for (It prev = hole; val < *--prev; hole = prev) *hole = std::move(*prev);
                *hole = std::move(val);
            }
        }
    }
    return last;
}

template <class It> void med3(It first, It mid, It last) {
    using std::swap;
    if (*mid < *first) swap(*mid, *first);
    if (*last < *mid) {
        swap(*last, *mid);
        if (*mid < *first) swap(*mid, *first);
    }
}

template <class It> void guess_median(It first, It mid, It last) {
    const diff_t<It> count = last - first;
    if (40 < count) {
        const diff_t<It> step = (count + 1) >> 3;
        const diff_t<It> two_step = step << 1;
        med3(first, first + step, first + two_step);
        med3(mid - step, mid, mid + step);
        med3(last - two_step, last - step, last);
        med3(first + step, mid, last - step);
    } else {
        med3(first, mid, last);
    }
}

template <class It> std::pair<It, It> partition_by_pivot(It first, It pfirst, It last) {
    using std::swap;
    It plast = std::next(pfirst);
    while (first < pfirst && !(*std::prev(pfirst) < *pfirst) && !(*pfirst < *std::prev(pfirst))) --pfirst;
    while (plast < last && !(*plast < *pfirst) && !(*pfirst < *plast)) ++plast;
    It gfirst = plast;
    It glast = pfirst;
    for (;;) {
        for (; gfirst < last; ++gfirst) {
            if (*pfirst < *gfirst) continue;
            else if (*gfirst < *pfirst) break;
            else if (plast != gfirst) { swap(*plast, *gfirst); ++plast; }
            else ++plast;
        }
        for (; first < glast; --glast) {
            const It glast_prev = std::prev(glast);
            if (*glast_prev < *pfirst) continue;
            else if (*pfirst < *glast_prev) break;
            else if (--pfirst != glast_prev) swap(*pfirst, *glast_prev);
        }
        if (glast == first && gfirst == last) return std::pair<It, It>(pfirst, plast);
        if (glast == first) {
            if (plast != gfirst) swap(*pfirst, *plast);
            ++plast;
            swap(*pfirst, *gfirst);
            ++pfirst;
            ++gfirst;
        } else if (gfirst == last) {
            if (--glast != --pfirst) swap(*glast, *pfirst);
            swap(*pfirst, *--plast);
        } else {
            swap(*gfirst, *--glast);
            ++gfirst;
        }
    }
}

template <class It, class Ty> void push_heap_by_index(It first, diff_t<It> hole, diff_t<It> top, Ty&& val) {
    for (diff_t<It> idx = (hole - 1) >> 1; top < hole && *(first + idx) < val; idx = (hole - 1) >> 1) {
        *(first + hole) = std::move(*(first + idx));
        hole = idx;
    }
    *(first + hole) = std::forward<Ty>(val);
}

template <class It, class Ty> void pop_heap_hole_by_index(It first, diff_t<It> hole, diff_t<It> bottom, Ty&& val) {
    const diff_t<It> top = hole;
    diff_t<It> idx = hole;
    const diff_t<It> max_non_leaf = (bottom - 1) >> 1;
    while (idx < max_non_leaf) {
        idx = 2 * idx + 2;
        if (*(first + idx) < *(first + (idx - 1))) --idx;
        *(first + hole) = std::move(*(first + idx));
        hole = idx;
    }
    if (idx == max_non_leaf && bottom % 2 == 0) {
        *(first + hole) = std::move(*(first + (bottom - 1)));
        hole = bottom - 1;
    }
    push_heap_by_index(first, hole, top, std::forward<Ty>(val));
}

template <class It> void heap_pop(It first, It last) {
    if (2 <= last - first) {
        --last;
        val_t<It> val(std::move(*last));
        *last = std::move(*first);
        pop_heap_hole_by_index(first, diff_t<It>(0), diff_t<It>(last - first), std::move(val));
    }
}

template <class It> void heap_make(It first, It last) {
    diff_t<It> bottom = last - first;
    for (diff_t<It> hole = bottom >> 1; hole > 0;) {
        --hole;
        val_t<It> val(std::move(*(first + hole)));
        pop_heap_hole_by_index(first, hole, bottom, std::move(val));
    }
}

template <class It> void sort_unchecked(It first, It last, diff_t<It> ideal) {
    for (;;) {
        if (last - first <= ISORT_MAX) { insertion_sort(first, last); return; }
        if (ideal <= 0) {
            heap_make(first, last);
            for (; last - first >= 2; --last) heap_pop(first, last);
            return;
        }
        It mid0 = first + ((last - first) >> 1);
        guess_median(first, mid0, std::prev(last));
        std::pair<It, It> mid = partition_by_pivot(first, mid0, last);
        ideal = (ideal >> 1) + (ideal >> 2);
        if (mid.first - first < last - mid.second) {
            sort_unchecked(first, mid.first, ideal);
            first = mid.second;
        } else {
            sort_unchecked(mid.second, last, ideal);
            last = mid.first;
        }
    }
}

}  // namespace msvc_stl

template <class It> void msvc_sort(It first, It last) { msvc_stl::sort_unchecked(first, last, last - first); }
// with a predicate: only vct_bxt.cpp's table of unique keys (no ties, any correct sort gives the same order)
#include <algorithm>
template <class It, class Pr> void msvc_sort(It first, It last, Pr pred) { std::sort(first, last, pred); }
