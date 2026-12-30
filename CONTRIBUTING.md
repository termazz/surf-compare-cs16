# Contributing

Bug reports, ideas and pull requests are welcome. For anything larger than a small fix, open an issue first so we can agree on the approach.

## Setup

The [README](README.md#run-it-yourself) says how to run the viewer. The tests need Python 3.11 or newer, numpy, and Node 18 or newer:

```
python -I run_tests.py                                  # everything
python -I -m unittest discover -s tests -p test_sg.py   # one Python file
node --test tests/core.test.js                          # one JavaScript file
```

Tests that need more are skipped without it, and the end of the run lists them: Chrome or Edge, Playwright for Node, g++, or real maps and demos
(`SC_REAL=<folder with cache/ and data/>`). The rest make their own small maps and demos and never use the network.

The WebAssembly files in `web/` are built from `sim/` with emscripten 7.0.5: see [sim/README.md](sim/README.md).

## Rules

- **No data that belongs to others.** Maps, textures, demos, replays and logs of runs stay out of the repository, also as test data.
  `cache/`, `data/` and the usual file types are git-ignored.
- **Go easy on Surf Gateway.** Keep downloads cached, and ask their admins before crawling many maps.
- **Test your change.** Add a test with each fix or feature; `run_tests.py` must pass.
- **Follow the code around you.** No new dependencies without a good reason.

Contributions are licensed under the GNU GPL v3, like the rest (see [LICENSE](LICENSE)).
