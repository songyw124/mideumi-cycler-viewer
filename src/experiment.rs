//! Loading an experiment (its CSV files) and the commands the UI calls.

use crate::data::{self, Segment, Series, Trace};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// The files exported after an experiment: `<name>-basic.csv`, `<name>-primitive.csv`,
/// `<name>-extended.csv`. They may be in different folders.
const KINDS: [&str; 3] = ["basic", "primitive", "extended"];

/// Series keys of the basic file. Extended columns are `ext:<column name>`.
const CURRENT: &str = "current";
const VOLTAGE: &str = "voltage";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentInfo {
    /// e.g. "export-exp276-2026-11-11"
    pub name: String,
    /// Wall-clock time of t = 0, milliseconds since the Unix epoch
    pub start_ms: f64,
    /// Seconds from t = 0 to the last sample or primitive
    pub duration: f64,
    /// Rows in the basic CSV
    pub samples: usize,
    pub primitives: Vec<Segment>,
    /// Columns of the extended file that have data, in file order
    pub extended: Vec<String>,
    pub warnings: Vec<String>,
}

struct Channel {
    series: Series,
    /// Pauses longer than this break the line
    gap: f64,
}

pub struct Experiment {
    pub info: ExperimentInfo,
    channels: HashMap<String, Channel>,
}

#[derive(Default)]
pub struct AppState {
    experiment: Mutex<Option<Arc<Experiment>>>,
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

fn read(path: &Path) -> Result<String, String> {
    std::fs::read(path)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .map_err(|e| format!("{}: {e}", file_name(path)))
}

/// Prefixes an error with the file name
fn in_file(path: &Path) -> impl Fn(String) -> String + '_ {
    move |e| format!("{}: {e}", file_name(path))
}

/// "…/export-exp276-2026-11-11-basic.csv" → ("export-exp276-2026-11-11", Some("basic")).
/// Without a known suffix: (file stem, None).
fn split_name(path: &Path) -> (String, Option<&'static str>) {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    for kind in KINDS {
        if let Some(prefix) = stem.strip_suffix(&format!("-{kind}")) {
            return (prefix.to_string(), Some(kind));
        }
    }
    (stem, None)
}

/// The kind of a file without a known suffix, from its header line.
fn sniff_kind(path: &Path) -> Option<&'static str> {
    let file = std::fs::File::open(path).ok()?;
    let mut header = String::new();
    BufReader::new(file).read_line(&mut header).ok()?;
    let cols: Vec<String> = header
        .trim_start_matches('\u{feff}')
        .split(',')
        .map(|c| c.trim().trim_matches('"').to_ascii_lowercase())
        .collect();
    let has = |name: &str| cols.iter().any(|c| c == name);
    if !has("time") {
        None
    } else if has("primitive") {
        Some("primitive")
    } else if has(CURRENT) || has(VOLTAGE) {
        Some("basic")
    } else {
        Some("extended")
    }
}

/// What a chosen file is, and the other files of its experiment found in the same folder.
#[derive(Debug, Default, Serialize)]
pub struct FoundFiles {
    /// "basic", "primitive" or "extended"; None if the file isn't recognised
    kind: Option<&'static str>,
    /// Experiment name, e.g. "export-exp276-2026-11-11"
    name: String,
    basic: Option<String>,
    primitive: Option<String>,
    extended: Option<String>,
}

impl FoundFiles {
    fn slot(&mut self, kind: &str) -> &mut Option<String> {
        match kind {
            "basic" => &mut self.basic,
            "primitive" => &mut self.primitive,
            _ => &mut self.extended,
        }
    }
}

pub fn find(path: &Path) -> FoundFiles {
    let (name, suffix_kind) = split_name(path);
    let kind = suffix_kind.or_else(|| sniff_kind(path));
    let mut found = FoundFiles {
        kind,
        name: name.clone(),
        ..Default::default()
    };
    if let Some(k) = kind {
        *found.slot(k) = Some(path.display().to_string());
    }
    // Siblings can only be found by name when this file follows the naming scheme
    if suffix_kind.is_some() {
        let dir = path.parent().unwrap_or(Path::new("."));
        for k in KINDS {
            let sibling: PathBuf = dir.join(format!("{name}-{k}.csv"));
            if found.slot(k).is_none() && sibling.is_file() {
                *found.slot(k) = Some(sibling.display().to_string());
            }
        }
    }
    found
}

pub fn load(
    basic_path: &Path,
    primitive_path: Option<&Path>,
    extended_path: Option<&Path>,
) -> Result<Experiment, String> {
    let mut warnings = Vec::new();

    let basic = data::parse_numeric(&read(basic_path)?).map_err(in_file(basic_path))?;
    if basic.time_ns.is_empty() {
        return Err(format!("{} has no data rows", file_name(basic_path)));
    }
    if basic.skipped_rows > 0 {
        warnings.push(format!(
            "{} unreadable rows skipped in {}",
            basic.skipped_rows,
            file_name(basic_path)
        ));
    }

    let primitives = match primitive_path {
        Some(p) => {
            let (prims, skipped) = data::parse_primitives(&read(p)?).map_err(in_file(p))?;
            if skipped > 0 {
                warnings.push(format!("{skipped} unreadable rows skipped in {}", file_name(p)));
            }
            prims
        }
        None => Vec::new(),
    };

    let extended = match extended_path {
        Some(p) => {
            let table = data::parse_numeric(&read(p)?).map_err(in_file(p))?;
            if table.skipped_rows > 0 {
                warnings.push(format!(
                    "{} unreadable rows skipped in {}",
                    table.skipped_rows,
                    file_name(p)
                ));
            }
            Some(table)
        }
        None => None,
    };

    // t = 0 is the earliest time in any file; the end is the latest
    let mut firsts = vec![basic.time_ns[0]];
    let mut lasts = vec![*basic.time_ns.last().unwrap()];
    if let (Some(a), Some(b)) = (primitives.first(), primitives.last()) {
        firsts.push(a.time_ns);
        lasts.push(b.time_ns);
    }
    if let Some(t) = &extended {
        if let (Some(&a), Some(&b)) = (t.time_ns.first(), t.time_ns.last()) {
            firsts.push(a);
            lasts.push(b);
        }
    }
    let start_ns = *firsts.iter().min().unwrap();
    let end_ns = *lasts.iter().max().unwrap();
    let duration = data::secs(end_ns - start_ns);

    let mut channels = HashMap::new();
    let mut add = |key: String, series: Series| {
        let gap = data::gap_threshold(&series.t);
        channels.insert(key, Channel { series, gap });
    };
    for name in [CURRENT, VOLTAGE] {
        match basic.column(name) {
            Some(values) => add(name.to_string(), data::series(&basic.time_ns, values, start_ns)),
            None => warnings.push(format!("no \"{name}\" column in {}", file_name(basic_path))),
        }
    }
    let mut extended_names = Vec::new();
    if let Some(t) = &extended {
        for (name, values) in &t.columns {
            let s = data::series(&t.time_ns, values, start_ns);
            if s.t.is_empty() || name.is_empty() {
                continue;
            }
            extended_names.push(name.clone());
            add(format!("ext:{name}"), s);
        }
    }

    Ok(Experiment {
        info: ExperimentInfo {
            name: split_name(basic_path).0,
            start_ms: start_ns as f64 / 1e6,
            duration,
            samples: basic.time_ns.len(),
            primitives: data::segments(&primitives, start_ns, duration),
            extended: extended_names,
            warnings,
        },
        channels,
    })
}

/// The experiment files and the files found next to `path`.
#[tauri::command]
pub fn find_files(path: String) -> FoundFiles {
    find(Path::new(&path))
}

#[tauri::command]
pub async fn open_experiment(
    basic: String,
    primitive: Option<String>,
    extended: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<ExperimentInfo, String> {
    // Parsing a long experiment takes a moment; keep it off the UI thread.
    let experiment = tauri::async_runtime::spawn_blocking(move || {
        load(
            Path::new(&basic),
            primitive.as_deref().map(Path::new),
            extended.as_deref().map(Path::new),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    let info = experiment.info.clone();
    *state.experiment.lock().unwrap() = Some(Arc::new(experiment));
    Ok(info)
}

/// Points to draw for `t0..t1` (seconds since the start) on a plot `buckets` pixels wide,
/// for each of the series `keys` ("current", "voltage", "ext:power", ...).
#[tauri::command]
pub async fn view(
    t0: f64,
    t1: f64,
    buckets: usize,
    keys: Vec<String>,
    state: tauri::State<'_, AppState>,
) -> Result<HashMap<String, Trace>, String> {
    let exp = state
        .experiment
        .lock()
        .unwrap()
        .clone()
        .ok_or("no experiment open")?;
    Ok(keys
        .into_iter()
        .filter_map(|key| {
            let ch = exp.channels.get(&key)?;
            Some((key, data::decimate(&ch.series, t0, t1, buckets, ch.gap)))
        })
        .collect())
}

/// CSV files given on the command line (or by "Open with"), to open on start.
#[tauri::command]
pub fn initial_paths() -> Vec<String> {
    std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cycler-viewer-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn splits_names() {
        for kind in KINDS {
            let (name, k) = split_name(Path::new(&format!("x/export-exp276-2026-11-11-{kind}.csv")));
            assert_eq!(name, "export-exp276-2026-11-11");
            assert_eq!(k, Some(kind));
        }
        assert_eq!(split_name(Path::new("other.csv")), ("other".to_string(), None));
    }

    #[test]
    fn finds_siblings_and_sniffs_kinds() {
        let dir = temp_dir("find");
        std::fs::write(dir.join("e-basic.csv"), "time,current,voltage\n").unwrap();
        std::fs::write(dir.join("e-primitive.csv"), "time,primitive\n").unwrap();
        std::fs::write(dir.join("renamed.csv"), "time,coulomb,power\n").unwrap();

        let f = find(&dir.join("e-primitive.csv"));
        assert_eq!(f.kind, Some("primitive"));
        assert_eq!(f.name, "e");
        assert!(f.basic.unwrap().ends_with("e-basic.csv"));
        assert!(f.primitive.unwrap().ends_with("e-primitive.csv"));
        assert!(f.extended.is_none());

        let f = find(&dir.join("renamed.csv"));
        assert_eq!(f.kind, Some("extended"));
        assert!(f.basic.is_none());
        assert!(f.extended.unwrap().ends_with("renamed.csv"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn loads_files_from_separate_folders() {
        let a = temp_dir("load-a");
        let b = temp_dir("load-b");
        std::fs::write(
            a.join("exp1-basic.csv"),
            "time,current,voltage\n2000000000,1.0,3.5\n3000000000,1.1,3.6\n",
        )
        .unwrap();
        std::fs::write(
            b.join("exp1-primitive.csv"),
            "time,primitive\n1500000000,ConstantCurrent\n1000000000,Pause\n",
        )
        .unwrap();
        std::fs::write(
            b.join("ext.csv"),
            "time,coulomb,temperature2\n2500000000,0.5,\n4000000000,0.6,25.0\n",
        )
        .unwrap();

        let exp = load(&a.join("exp1-basic.csv"), Some(&b.join("exp1-primitive.csv")), None).unwrap();
        assert_eq!(exp.info.name, "exp1");
        assert_eq!(exp.info.start_ms, 1000.0);
        assert!((exp.info.duration - 2.0).abs() < 1e-9);
        assert_eq!(exp.info.primitives.len(), 2);
        assert_eq!(exp.info.primitives[0].name, "Pause");
        assert_eq!(exp.channels[CURRENT].series.t, vec![1.0, 2.0]);
        assert!(exp.info.extended.is_empty());
        assert!(exp.info.warnings.is_empty());

        let exp = load(&a.join("exp1-basic.csv"), None, Some(&b.join("ext.csv"))).unwrap();
        assert_eq!(exp.info.extended, ["coulomb", "temperature2"]);
        assert!((exp.info.duration - 2.0).abs() < 1e-9);
        assert_eq!(exp.channels["ext:temperature2"].series.t, vec![2.0]);
        assert_eq!(exp.channels[VOLTAGE].series.t, vec![0.0, 1.0]);

        std::fs::remove_dir_all(&a).unwrap();
        std::fs::remove_dir_all(&b).unwrap();
    }
}
