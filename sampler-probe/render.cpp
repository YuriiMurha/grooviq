#include <algorithm>
#include <chrono>
#include <cstring>
#include <thread>
#include <barrier>
#include <cmath>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
#include "bungee/Stream.h"
#ifndef BUNGEE_SCALAR
#include "rubberband/RubberBandStretcher.h"
#include "signalsmith-stretch.h"

using R = RubberBand::RubberBandStretcher;
#endif
using Audio = std::vector<std::vector<float>>;
using Pointers = std::vector<float *>;

static Pointers channels(Audio &x, int offset = 0) {
    Pointers ptrs;
    for (auto &row : x) ptrs.push_back(row.data() + offset);
    return ptrs;
}

static void bungee(const Audio &x, Audio &y, double pitch, int rate = 48000) {
    int c = x.size(), n = x[0].size(), m = y[0].size();
    Bungee::Stretcher<Bungee::Basic> engine({rate, rate}, c);
    Bungee::Request request{};
    request.position = 0;
    request.speed = double(n) / m;
    request.pitch = pitch;
    engine.preroll(request);
    int written = 0;
    const int stride = engine.maxInputFrameCount();
    std::vector<float> buf(c * stride);
    for (int grain = 0; grain < 100000 && written < m; ++grain) {
        auto in = engine.specifyGrain(request);
        if (in.end - in.begin > stride) throw std::runtime_error("grain too large");
        for (int k = 0; k < c; ++k)
            for (int i = in.begin; i < in.end; ++i)
                buf[k * stride + i - in.begin] = i >= 0 && i < n ? x[k][i] : 0;
        engine.analyseGrain(buf.data(), stride, std::max(0, -in.begin), std::max(0, in.end - n));
        Bungee::OutputChunk out{};
        engine.synthesiseGrain(out);
        double start = out.request[0]->position, end = out.request[1]->position;
        if (std::isfinite(start) && end > start) {
            int skip = std::round(std::max(0., -start) * out.frameCount / (end - start));
            int take = std::min(out.frameCount - skip, m - written);
            if (take > 0) {
                for (int k = 0; k < c; ++k)
                    std::copy_n(out.data + k * out.channelStride + skip, take, y[k].data() + written);
                written += take;
            }
        }
        engine.next(request);
    }
    if (written != m) throw std::runtime_error("incomplete Bungee output");
}

static void render(const std::string &name, Audio &x, Audio &y, double pitch, bool vocal) {
    int c = x.size(), n = x[0].size(), m = y[0].size();
#ifdef BUNGEE_SCALAR
    if (name != "bungee_scalar") throw std::runtime_error("unknown scalar engine");
    return bungee(x, y, pitch);
#else
    if (name == "bungee") return bungee(x, y, pitch);
    if (name == "ss") {
        signalsmith::stretch::SignalsmithStretch<float> s(42);
        s.presetDefault(c, 48000);
        s.setTransposeFactor(pitch);
        if (vocal) { s.setFormantBase(200.f / 48000); s.setFormantFactor(1, true); }
        auto input = channels(x), output = channels(y);
        if (!s.exact(input, n, output, m)) throw std::runtime_error("too short");
        return;
    }
    if (name != "r2" && name != "r3") throw std::runtime_error("unknown method");
    R r(48000, c, R::OptionThreadingNever | (name == "r3" ? R::OptionEngineFiner : 0) |
        (vocal ? R::OptionFormantPreserved : 0), double(m) / n, pitch);
    r.setExpectedInputDuration(n);
    r.setMaxProcessSize(1024);
    int pos = 0;
    for (int i = 0; i < n; i += 1024)
        r.study(channels(x, i).data(), std::min(1024, n-i), i + 1024 >= n);
    for (int i = 0; i < n; i += 1024) {
        r.process(channels(x, i).data(), std::min(1024, n-i), i + 1024 >= n);
        while (r.available() > 0) {
            if (pos + r.available() > m) throw std::runtime_error("excess Rubber Band frames");
            pos += r.retrieve(channels(y, pos).data(), r.available());
        }
    }
    if (pos != m) throw std::runtime_error("incomplete Rubber Band output");
#endif
}

// A separate test drives Bungee's real streaming API at different host quanta.
// Trim its initial latency using the reported source position, then drain with silence.
static void stream(const Audio &x, Audio &y, double pitch, int rate, int block) {
    int c = x.size(), n = x[0].size(), m = y[0].size();
    Bungee::Stretcher<Bungee::Basic> engine({rate, rate}, c);
    Bungee::Stream<Bungee::Basic> driver(engine, block, c);
    const double ratio = double(m) / n;
    Audio buf(c, std::vector<float>(int(std::ceil(block * ratio)) + 1));
    auto dest = channels(buf);
    std::vector<const float *> src(c);
    int written = 0, skip = -1;
    for (int i = 0; i < n + 2 * rate && written < m; i += block) {
        int take = i >= n ? block : std::min(n-i, block);
        if (i < n) for (int k = 0; k < c; ++k) src[k] = x[k].data()+i;
        int got = driver.process(i < n ? src.data() : nullptr, dest.data(), take, take*ratio, pitch);
        if (skip < 0) skip = std::max(0, int(std::round(got - driver.outputPosition()*ratio)));
        int drop = std::min(got, skip);
        skip -= drop;
        int copy = std::min(m-written, got-drop);
        for (int k = 0; k < c; ++k)
            std::copy_n(buf[k].data()+drop, copy, y[k].data()+written);
        written += copy;
    }
    if (written != m) throw std::runtime_error("incomplete stream");
}

// Each note owns its DSP state. The silent context cannot leak a neighboring hit.
static Audio slice(const Audio &x, int id) {
    constexpr int lead = 4096, length = 32000;
    const double pitch[] = {0.5, 1., 2.};
    if (id < 0 || id >= 3 || x[0].size() != 3 * length) throw std::runtime_error("slice input");
    Audio input(2, std::vector<float>(lead + length));
    for (int k = 0; k < 2; ++k)
        std::copy_n(x[k].data() + id * length, length, input[k].data() + lead);
    Audio result(2, std::vector<float>((lead + length) * 5 / 4));
    bungee(input, result, pitch[id]);
    for (auto &row : result) row.erase(row.begin(), row.begin() + lead * 5 / 4);
    return result;
}

static void sequence(const Audio &x, Audio &y, const std::string &order) {
    bool parallel = order.front() == 'p';
    std::string ids = order.substr(parallel ? 1 : 0);
    y.assign(2, std::vector<float>(40000 * ids.size()));
    auto put = [&](int pos) {
        auto part = slice(x, ids[pos] - '0');
        for (int k = 0; k < 2; ++k)
            std::copy_n(part[k].data(), 40000, y[k].data() + pos * 40000);
    };
    if (parallel) {
        if (ids.size() != 2) throw std::runtime_error("two threads expected");
        std::barrier gate(2);
        std::thread second([&] { gate.arrive_and_wait(); put(1); });
        gate.arrive_and_wait();
        put(0);
        second.join();
    } else {
        for (int j = 0; j < int(ids.size()); ++j) put(j);
    }
}

// Pull from a preloaded source. Retain the unused portion of just one internal
// output block across host calls. Feed exactly 256 frames even on the last call.
static void buffered(const Audio &x, Audio &y, double pitch, int host) {
    constexpr int quantum = 256;
    int c = x.size(), n = x[0].size(), m = y[0].size();
    if (n % quantum || host < 1) throw std::runtime_error("fixture geometry");
    double ratio = double(m) / n;
    Bungee::Stretcher<Bungee::Basic> engine({48000, 48000}, c);
    Bungee::Stream<Bungee::Basic> driver(engine, quantum, c);
    Audio buf(c, std::vector<float>(int(std::ceil(quantum * ratio)) + 1));
    auto dest = channels(buf);
    std::vector<const float *> src(c);
    int input = 0, skip = -1, pos = 0, end = 0, first = -1, initialDrop = 0, peak = 0;
    for (int base = 0; base < m; base += host) {
        for (int written = base; written < std::min(base + host, m);) {
            if (pos == end) {
                if (input > n + 96000) throw std::runtime_error("buffer failed to drain");
                if (input < n) for (int k = 0; k < c; ++k) src[k] = x[k].data() + input;
                end = driver.process(input < n ? src.data() : nullptr, dest.data(),
                                     quantum, quantum * ratio, pitch);
                input += quantum;
                if (skip < 0) initialDrop = skip = std::max(0, int(std::round(end - driver.outputPosition()*ratio)));
                pos = std::min(skip, end);
                skip -= pos;
                if (pos == end) continue;
                if (first < 0) first = input;
            }
            int take = std::min(end - pos, std::min(base + host, m) - written);
            for (int k = 0; k < c; ++k)
                std::copy_n(buf[k].data() + pos, take, y[k].data() + written);
            written += take;
            pos += take;
        }
        peak = std::max(peak, end - pos);
    }
    std::cout << first << ' ' << initialDrop << ' ' << peak << ' ' << buf[0].size() * c * sizeof(float) << '\n';
}

int main(int argc, char **argv) {
    if (argc != 9 && argc != 12) return 1;
    int c = std::stoi(argv[4]), count = std::stoi(argv[8]);
    std::ifstream input(argv[2], std::ios::binary | std::ios::ate);
    if (!input || c < 1 || c > 2 || input.tellg() <= 0 || input.tellg() % (c * 4)) return 2;
    const int rate = argc == 12 ? std::stoi(argv[9]) : 48000;
    const std::string mode = argc == 12 ? argv[10] : "base";
    int n = int(input.tellg()) / (c * 4), m = std::round(n * std::stod(argv[5]));
    double pitch = std::stod(argv[6]);
    std::vector<float> data(n * c);
    input.seekg(0);
    if (!input.read(reinterpret_cast<char *>(data.data()), data.size() * 4)) return 3;
    Audio x(c, std::vector<float>(n));
    for (int i = 0; i < n; ++i) for (int k = 0; k < c; ++k) x[k][i] = data[i*c+k];
    std::vector<float> first;
    for (int j = 0; j < count; ++j) {
        using Clock = std::chrono::steady_clock;
        auto t = count > 1 ? Clock::now() : Clock::time_point{};
        Audio y(c, std::vector<float>(m));
        if (mode == "slices") {
            if (c != 2) return 6;
            sequence(x, y, argv[11]);
            m = y[0].size();
        } else if (mode == "buffered") buffered(x, y, pitch, std::stoi(argv[11]));
        else if (mode == "parallel") {
            Audio other(c, std::vector<float>(m));
            std::barrier start(2);
            auto work = [&](Audio &dst) { start.arrive_and_wait(); bungee(x, dst, pitch, rate); };
            std::thread second(work, std::ref(other));
            work(y);
            second.join();
            for (int k=0; k<c; ++k)
                if (std::memcmp(y[k].data(), other[k].data(), m*4)) return 5;
        } else if (mode == "stream") stream(x, y, pitch, rate, std::stoi(argv[11]));
        else if (mode == "wide") bungee(x, y, pitch, rate);
        else render(argv[1], x, y, pitch, argv[7][0] == '1');
        if (count > 1) std::cout << std::chrono::duration<double, std::milli>(Clock::now()-t).count() << '\n';
        data.resize(m*c);
        for (int i = 0; i < m; ++i) for (int k = 0; k < c; ++k) data[i*c+k] = y[k][i];
        if (!j) first = data;
        else if (first != data) throw std::runtime_error("local repeat differs");
    }
    std::ofstream out(argv[3], std::ios::binary);
    return out.write(reinterpret_cast<char *>(first.data()), first.size()*4) ? 0 : 4;
}
