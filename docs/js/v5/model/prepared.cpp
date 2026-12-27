// Build against the guarded W3 translation unit plus W1's detail patch.
// Keep its original infer entry point. Extend admission to *both* new paths.
#include <map>
#define ssm_infer_detail ssm_infer_detail_impl
#include "guard.cpp"
#undef ssm_infer_detail

namespace {
std::map<int, sim::Parser::Prepared> charts;
int next_id = 1;

void admit(const char* data, int len) {
    if (!data || len <= 0) throw std::invalid_argument("empty chart");
    if (auto e = check_chart(View(data, size_t(len)))) throw std::invalid_argument(e);
}

template<class F>
int checked(F run) {
    g_last_error.clear();
    try {
        return run();
    } catch (const std::exception& e) {
        set_error(e.what());
    } catch (...) {
        set_error("V5 chart error");
    }
    return -1;
}

template<class F>
int prepared(int handle, int id, F run) {
    return checked([&] {
        if (handle < 1 || size_t(handle) > g_engines.size() || !g_engines[handle-1])
            throw std::invalid_argument("invalid engine handle");
        auto it = charts.find(id);
        if (it == charts.end()) throw std::invalid_argument("invalid chart handle");
        sim::Profile prof;
        return run(*g_engines[handle-1], it->second, prof);
    });
}
} // namespace

extern "C" {
int ssm_infer_detail(int handle, const char* data, int len, double rate, double* out,
                     double* rows, int capacity, int* count, int* hardest) {
    return checked([&] {
        admit(data, len);
        return ssm_infer_detail_impl(handle, data, len, rate, out, rows, capacity, count, hardest);
    });
}

int ssm_prepare_chart(const char* data, int len) {
    return checked([&] {
        admit(data, len);
        if (next_id == std::numeric_limits<int>::max()) throw std::overflow_error("too many charts");
        charts.emplace(next_id, sim::Parser::prepare(View(data, size_t(len))));
        return next_id++;
    });
}

void ssm_destroy_chart(int id) {
    charts.erase(id);
}

int ssm_infer_prepared(int handle, int id, double rate, double* out) {
    return prepared(handle, id, [&](auto& engine, const auto& input, auto& prof) {
        if (!out) throw std::invalid_argument("empty output");
        write_total(engine.infer_text(input, prof, rate), out);
        return 0;
    });
}

int ssm_infer_prepared_detail(int handle, int id, double rate, double* out, double* rows,
                              int capacity, int* count, int* hardest) {
    return prepared(handle, id, [&](auto& engine, const auto& input, auto& prof) {
        const bool query = !rows && capacity == 0;
        if (!count || !hardest || count == hardest || capacity < 0 || (!query && (!out || !rows)))
            throw std::invalid_argument("invalid detail output");
        sim::Result result;
        if (!engine.infer_detail(input, prof, rate, result, rows, capacity, *count, *hardest))
            return 1;
        write_total(result, out);
        return 0;
    });
}
} // extern "C"
