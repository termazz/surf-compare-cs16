// ease.h - smooth accel (the line type s6x), in hlsim.cpp: max accel, plus
// an offset, as a hand on a mouse does it. The simulator flies max accel ahead of the player, and the view follows the evened out
// curve of where that looks: so it turns into a bend before the bend, and through the middle of the small corners of a curved ramp. On a
// change of sides the last key stays down until the view has slowed down, about when it turns round. All of it depends on the state
// between two ticks alone, so a split line plays as a whole one.
#ifndef EASE_H
#define EASE_H

#include <algorithm>
#include <cmath>
#include <iterator>
#include <vector>

static constexpr double EASE_MAX = 300;                              // how smooth it can be, in ms

// a smooth strafe between two ticks: how far the view turned in the last tick and the one before (degrees; kept on every line),
// how long the other side's key still stays down, and the views worked out for the next ticks, for which line
struct Ease {
    double turned[2] = {}; int hold = 0, at = 0, n = 0; double view[20] = {}, off = 0, ease = 0; int dir = 0;
    void turn(double from, double to) { turned[1] = turned[0]; turned[0] = std::remainder(to - from, 360.0); }   // every tick
    void stop() { n = hold = 0; }                                    // a tick of any other line
};

// the curve closest to y that bends evenly: least squares, with a price on how much the bending changes from tick to tick (its third
// difference), which goes on from the three views in before. What wiggles faster than about 2 pi ease ticks is evened out; a
// steady turn stays as it is
static void even_out(std::vector<double>& y, const double* before, double ease) {
    static const double k[4] = {-1, 3, -3, 1};
    const int n = int(y.size()); const double price = ease * ease * ease * ease * ease * ease;
    std::vector<double> a(size_t(4 * n));                            // a[4 i + d]: row i, column i - d
    auto at = [&](int i, int j) -> double& { return a[size_t(4 * i + i - j)]; };
    for (int i = 0; i < n; i++) at(i, i) = 1;
    for (int i = 0; i < n; i++) {                                    // the difference over i - 3 .. i
        const int f = i - 3; double known = 0;
        for (int p = 0; p < 4 && f + p < 0; p++) known += k[p] * before[f + p + 3];
        for (int p = std::max(0, -f); p < 4; p++) {
            y[size_t(f + p)] -= price * k[p] * known;
            for (int q = std::max(0, -f); q <= p; q++) at(f + p, f + q) += price * k[p] * k[q];
        }
    }
    for (int i = 0; i < n; i++) {                                    // LDL^T, then solved
        const int lo = std::max(0, i - 3);
        for (int j = lo; j <= i; j++) {
            double v = at(i, j);
            for (int q = lo; q < j; q++) v -= at(i, q) * at(j, q) * at(q, q);
            at(i, j) = i == j ? v : v / at(j, j);
        }
        for (int j = lo; j < i; j++) y[size_t(i)] -= at(i, j) * y[size_t(j)];
    }
    for (int i = 0; i < n; i++) y[size_t(i)] /= at(i, i);
    for (int i = n - 1; i >= 0; i--) for (int j = std::max(0, i - 3); j < i; j++) y[size_t(j)] -= at(i, j) * y[size_t(i)];
}

// the view of the next tick, for a line off degrees further into the turn, evened out over ms. yaw: the view now; other_down:
// only the other side's key was down in the last tick; look(n, hold): where max accel turns the view in the next n ticks (or fewer, but
// one at least), the other side's key for the first `hold`, the angles going on from yaw without a jump at 180. After it e.hold says whether the
// other side's key is down in this tick. A few views are worked out at a time, to look ahead less often
template <class Look>
static double ease_view(Ease& e, double off, double ms, double tick, int dir, bool other_down, double yaw, const Look& look) {
    const double ease = ms / 1000 / tick;                            // in ticks
    if (!other_down) e.hold = 0;
    else if (!e.hold) e.hold = 1 + int(std::lround(ease));
    if (e.hold) e.hold--;
    if (e.at >= e.n || e.off != off || e.ease != ms || e.dir != dir) {
        std::vector<double> y = look(std::max(4, int(std::ceil(5 * ease))), e.hold);
        const double before[3] = {yaw - e.turned[0] - e.turned[1], yaw - e.turned[0], yaw};
        even_out(y, before, ease);
        e.n = std::min({std::max(1, int(std::lround(ease / 2))), int(y.size()), int(std::size(e.view))});
        std::copy_n(y.begin(), e.n, e.view);
        e.at = 0; e.off = off; e.ease = ms; e.dir = dir;
    }
    return e.view[e.at++];
}

#endif
