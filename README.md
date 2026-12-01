# Mideumi Cycler Viewer

Viewer for cell-cycler experiment exports, for checking what actually happened
during an experiment.

Tauri 2 + Rust backend, plain HTML/CSS/JS frontend (no npm, no build step), the
same stack and look as Mideumi Serial Terminal and Mideumi Instrument Control.

## Experiment files

Each experiment is exported as three CSV files with a common name:

| File | Columns | |
| --- | --- | --- |
| `<name>-basic.csv` | `time,current,voltage` | required |
| `<name>-primitive.csv` | `time,primitive` | optional |
| `<name>-extended.csv` | `time,coulomb,energy,power,temperature2` | optional |

`time` is nanoseconds since the Unix epoch. Each file is chosen with its own
button in the toolbar, so they can be in different folders. Choosing one also
picks up the others if they are in the same folder under the same name. Dropped
files go to the matching slot (by name, or by their columns if renamed).
Rows don't need to be in time order (the primitive export usually isn't), and
empty cells are skipped.

## Features

- Current and voltage in stacked graphs with a shared time axis, plus a graph
  for each extended column switched on with its checkbox (power and
  temperature2 by default)
- X axis in elapsed time since the start of the experiment: `03:10` (mm:ss), or
  `1:03:10` (h:mm:ss) for experiments of an hour or more; fractions of a second
  appear when zoomed in
- Coloured bar of the primitives (CC, CV, Pause, Pulse, ...), with each step also
  shaded faintly behind the graphs. Each primitive lasts until the next one starts.
- Cursor readout: elapsed and clock time, current, voltage, and the running step
  with its start, end and duration
- Gaps in the recording are drawn as breaks in the line rather than joined
- Millions of samples stay fast: each pixel column draws its first, lowest,
  highest and last sample, so spikes are never hidden

| Action | Does |
| --- | --- |
| Drag across the graph | Zoom to that time range |
| Double-click, or Home | Zoom out to the whole experiment |
| Backspace / **Back** | Previous zoom |
| Mouse wheel | Zoom in or out at the cursor |
| Shift+drag, middle-drag, Shift+wheel, ←/→ | Pan |
| Click a step in the coloured bar | Zoom to that step |
| Ctrl+O, or drop files on the window | Choose the primitive file / the files |

## Install the tools (once per PC)

1. **Visual Studio Build Tools** (C++ compiler and linker for Rust on Windows):
   install "Build Tools for Visual Studio" from
   <https://visualstudio.microsoft.com/visual-cpp-build-tools/> and tick
   **Desktop development with C++**. Or: `winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"`
2. **Rust**: `winget install Rustlang.Rustup`, or run `rustup-init.exe` from
   <https://rustup.rs>. Open a new terminal afterwards and check `cargo --version`.
3. **WebView2** is already part of Windows 11.
4. Only for building installers: `cargo install tauri-cli --version "^2" --locked`.

Node.js is not needed.

## Run

```
cargo run            # debug build, opens the window
cargo run --release  # faster with big files, no console window
cargo test           # unit tests
```

CSV paths given on the command line are opened on start:
`cargo run --release -- D:\data\export-exp276-2026-11-11-basic.csv`.

Building an installer: `cargo tauri build`. Releases are built by GitHub Actions;
see [RELEASING.md](RELEASING.md). The portable Windows executable is
`target\release\mideumi-cycler-viewer.exe` after `cargo build --release`.
