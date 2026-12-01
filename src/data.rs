//! CSV parsing and plot decimation. Nothing here depends on Tauri, so it is unit-tested directly.
//!
//! Times in the CSV files are nanoseconds since the Unix epoch. Everything handed to the UI is
//! in seconds since the start of the experiment (f64 keeps sub-microsecond resolution for years).

use serde::Serialize;

/// One measured quantity, sorted by time, without missing values.
/// `t` is seconds since the experiment start.
#[derive(Debug, Default, Clone)]
pub struct Series {
    pub t: Vec<f64>,
    pub y: Vec<f32>,
}

/// A numeric CSV file: the `time` column and every other column. Empty cells are NaN.
#[derive(Debug, Default)]
pub struct NumericTable {
    pub time_ns: Vec<i64>,
    pub columns: Vec<(String, Vec<f32>)>,
    /// Rows without a readable time
    pub skipped_rows: usize,
}

/// The start of one primitive (CC, CV, Pause, ...), as listed in the primitive CSV.
#[derive(Debug, Clone, PartialEq)]
pub struct Primitive {
    pub time_ns: i64,
    pub name: String,
}

/// A primitive with its extent. A primitive lasts until the next one starts;
/// the last one lasts until the end of the experiment.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub name: String,
}

/// Points to draw for one series. `None` breaks the line (a gap in the recording).
#[derive(Debug, Default, Serialize)]
pub struct Trace {
    pub t: Vec<f64>,
    pub y: Vec<Option<f32>>,
    /// True when several samples were merged per pixel column
    pub decimated: bool,
}

pub fn secs(ns: i64) -> f64 {
    ns as f64 * 1e-9
}

fn clean(field: &str) -> &str {
    field.trim().trim_matches('"')
}

fn split_header(line: &str) -> Vec<String> {
    line.trim_start_matches('\u{feff}')
        .split(',')
        .map(|c| clean(c).to_string())
        .collect()
}

fn column_index(header: &[String], name: &str) -> Option<usize> {
    header.iter().position(|c| c.eq_ignore_ascii_case(name))
}

fn parse_time(field: &str) -> Option<i64> {
    let f = clean(field);
    f.parse::<i64>().ok().or_else(|| {
        f.parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(|v| v as i64)
    })
}

fn parse_value(field: Option<&str>) -> f32 {
    field
        .and_then(|f| clean(f).parse::<f32>().ok())
        .unwrap_or(f32::NAN)
}

fn non_empty_lines(text: &str) -> impl Iterator<Item = &str> {
    text.lines().filter(|l| !l.trim().is_empty())
}

/// Parses a numeric CSV (basic or extended). Rows are sorted by time if they aren't already.
pub fn parse_numeric(text: &str) -> Result<NumericTable, String> {
    let mut lines = non_empty_lines(text);
    let header = split_header(lines.next().ok_or("the file is empty")?);
    let ti = column_index(&header, "time").ok_or("no \"time\" column")?;
    let names: Vec<(usize, String)> = header
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != ti)
        .map(|(i, n)| (i, n.clone()))
        .collect();

    let mut time_ns = Vec::new();
    let mut cols: Vec<Vec<f32>> = vec![Vec::new(); names.len()];
    let mut skipped_rows = 0;
    let mut fields: Vec<&str> = Vec::with_capacity(header.len());
    for line in lines {
        fields.clear();
        fields.extend(line.split(','));
        let Some(t) = fields.get(ti).and_then(|f| parse_time(f)) else {
            skipped_rows += 1;
            continue;
        };
        time_ns.push(t);
        for (col, (i, _)) in cols.iter_mut().zip(&names) {
            col.push(parse_value(fields.get(*i).copied()));
        }
    }

    let mut table = NumericTable {
        time_ns,
        columns: names.into_iter().map(|(_, n)| n).zip(cols).collect(),
        skipped_rows,
    };
    table.sort_by_time();
    Ok(table)
}

impl NumericTable {
    fn sort_by_time(&mut self) {
        if self.time_ns.windows(2).all(|w| w[0] <= w[1]) {
            return;
        }
        let mut order: Vec<usize> = (0..self.time_ns.len()).collect();
        order.sort_by_key(|&i| self.time_ns[i]);
        self.time_ns = order.iter().map(|&i| self.time_ns[i]).collect();
        for (_, col) in &mut self.columns {
            *col = order.iter().map(|&i| col[i]).collect();
        }
    }

    pub fn column(&self, name: &str) -> Option<&[f32]> {
        self.columns
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, c)| c.as_slice())
    }
}

/// Parses the primitive CSV (`time,primitive`), sorted by time.
/// Returns the primitives and the number of unreadable rows.
pub fn parse_primitives(text: &str) -> Result<(Vec<Primitive>, usize), String> {
    let mut lines = non_empty_lines(text);
    let header = split_header(lines.next().ok_or("the file is empty")?);
    let ti = column_index(&header, "time").ok_or("no \"time\" column")?;
    let ni = column_index(&header, "primitive")
        .or_else(|| (0..header.len()).find(|&i| i != ti))
        .ok_or("no \"primitive\" column")?;

    let mut out = Vec::new();
    let mut skipped = 0;
    for line in lines {
        let fields: Vec<&str> = line.split(',').collect();
        let time = fields.get(ti).and_then(|f| parse_time(f));
        let name = fields.get(ni).map(|f| clean(f)).filter(|n| !n.is_empty());
        match (time, name) {
            (Some(time_ns), Some(name)) => out.push(Primitive {
                time_ns,
                name: name.to_string(),
            }),
            _ => skipped += 1,
        }
    }
    out.sort_by_key(|p| p.time_ns);
    Ok((out, skipped))
}

pub fn segments(prims: &[Primitive], start_ns: i64, end_s: f64) -> Vec<Segment> {
    prims
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let start = secs(p.time_ns - start_ns);
            let end = prims
                .get(i + 1)
                .map(|n| secs(n.time_ns - start_ns))
                .unwrap_or(end_s.max(start));
            Segment {
                start,
                end,
                name: p.name.clone(),
            }
        })
        .collect()
}

/// Builds a series from a table column, dropping empty cells.
pub fn series(time_ns: &[i64], values: &[f32], start_ns: i64) -> Series {
    let mut s = Series::default();
    for (&t, &y) in time_ns.iter().zip(values) {
        if y.is_finite() {
            s.t.push(secs(t - start_ns));
            s.y.push(y);
        }
    }
    s
}

/// A pause in the recording longer than this is drawn as a break in the line:
/// 20 typical sample intervals, but at least one second.
pub fn gap_threshold(t: &[f64]) -> f64 {
    if t.len() < 3 {
        return f64::INFINITY;
    }
    let mut dt: Vec<f64> = t.windows(2).map(|w| w[1] - w[0]).collect();
    let mid = dt.len() / 2;
    let (_, median, _) = dt.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    (*median * 20.0).max(1.0)
}

impl Trace {
    fn point(&mut self, t: f64, y: f32) {
        self.t.push(t);
        self.y.push(Some(y));
    }

    fn gap(&mut self, t: f64) {
        if matches!(self.y.last(), Some(Some(_))) {
            self.t.push(t);
            self.y.push(None);
        }
    }
}

/// Bucket being collected: (bucket number, [first, min, max, last] sample indices)
type Bucket = Option<(i64, [usize; 4])>;

fn flush(out: &mut Trace, s: &Series, bucket: &mut Bucket) {
    if let Some((_, mut idx)) = bucket.take() {
        idx.sort_unstable();
        let mut prev = usize::MAX;
        for i in idx {
            if i != prev {
                out.point(s.t[i], s.y[i]);
                prev = i;
            }
        }
    }
}

/// Points of `s` to draw between `t0` and `t1` on a plot `buckets` pixels wide.
///
/// With few enough samples they are returned as they are. Otherwise each pixel column keeps its
/// first, lowest, highest and last sample, so the line looks exactly like the full data (spikes
/// included) while staying a few thousand points. One sample on each side of the range is
/// included so the line runs to the plot edges.
pub fn decimate(s: &Series, t0: f64, t1: f64, buckets: usize, gap: f64) -> Trace {
    let mut out = Trace::default();
    if s.t.is_empty() || !(t1 > t0) {
        return out;
    }
    let buckets = buckets.max(1);
    let i0 = s.t.partition_point(|&t| t < t0).saturating_sub(1);
    let i1 = (s.t.partition_point(|&t| t <= t1) + 1).min(s.t.len());
    if i0 >= i1 {
        return out;
    }
    let raw = i1 - i0 <= buckets * 4;
    out.decimated = !raw;
    let width = (t1 - t0) / buckets as f64;

    let mut prev_t: Option<f64> = None;
    let mut bucket: Bucket = None;
    for i in i0..i1 {
        let t = s.t[i];
        if let Some(p) = prev_t {
            if t - p > gap {
                flush(&mut out, s, &mut bucket);
                out.gap((p + t) / 2.0);
            }
        }
        prev_t = Some(t);
        if raw {
            out.point(t, s.y[i]);
            continue;
        }
        // Samples just outside the range get bucket -1 or `buckets`, i.e. one of their own
        let b = ((t - t0) / width).floor() as i64;
        let same = matches!(bucket, Some((bi, _)) if bi == b);
        if same {
            let idx = &mut bucket.as_mut().unwrap().1;
            if s.y[i] < s.y[idx[1]] {
                idx[1] = i;
            }
            if s.y[i] > s.y[idx[2]] {
                idx[2] = i;
            }
            idx[3] = i;
        } else {
            flush(&mut out, s, &mut bucket);
            bucket = Some((b, [i; 4]));
        }
    }
    flush(&mut out, s, &mut bucket);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASIC: &str = "time,current,voltage\r\n\
        1794395733047966000,2.4999387,3.6403816\r\n\
        1794395733014636000,2.5000002,3.6403604\r\n\
        1794395733081296000,2.5000484,\r\n\
        \r\n\
        garbage,1,2\r\n";

    const PRIMITIVE: &str = "time,primitive
1794409360964000000,PulsedCurrent
1794400057894000000,ConstantVoltage
1794393984963000000,Pause
1794394045064000000,ConstantCurrent
";

    #[test]
    fn parses_and_sorts_basic() {
        let t = parse_numeric(BASIC).unwrap();
        assert_eq!(
            t.time_ns,
            vec![1794395733014636000, 1794395733047966000, 1794395733081296000]
        );
        assert_eq!(t.column("current").unwrap(), &[2.5000002, 2.4999387, 2.5000484]);
        let v = t.column("Voltage").unwrap();
        assert_eq!(&v[..2], &[3.6403604, 3.6403816]);
        assert!(v[2].is_nan());
        assert_eq!(t.skipped_rows, 1);
    }

    #[test]
    fn extended_with_empty_cells() {
        let text = "time,coulomb,energy,power,temperature2\n\
            1794427200098000000,4.3343353,17.371262,4.287927,\n\
            1794427200298000000,4.334392,17.371502,4.291295,25.74673\n";
        let t = parse_numeric(text).unwrap();
        let temp = t.column("temperature2").unwrap();
        assert!(temp[0].is_nan());
        assert_eq!(temp[1], 25.74673);
        let s = series(&t.time_ns, temp, t.time_ns[0]);
        assert_eq!(s.y, vec![25.74673]);
        assert!((s.t[0] - 0.2).abs() < 1e-9);
    }

    #[test]
    fn missing_time_column() {
        assert!(parse_numeric("a,b\n1,2\n").is_err());
        assert!(parse_numeric("").is_err());
    }

    #[test]
    fn primitives_become_sorted_segments() {
        let (p, skipped) = parse_primitives(PRIMITIVE).unwrap();
        assert_eq!(skipped, 0);
        let names: Vec<&str> = p.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Pause", "ConstantCurrent", "ConstantVoltage", "PulsedCurrent"]);
        let start = p[0].time_ns;
        let seg = segments(&p, start, 20000.0);
        assert_eq!(seg[0].start, 0.0);
        assert!((seg[0].end - 60.101).abs() < 1e-6);
        assert_eq!(seg[1].start, seg[0].end);
        assert_eq!(seg[3].end, 20000.0);
    }

    fn ramp(n: usize, dt: f64) -> Series {
        Series {
            t: (0..n).map(|i| i as f64 * dt).collect(),
            y: (0..n).map(|i| (i % 7) as f32).collect(),
        }
    }

    #[test]
    fn small_ranges_are_raw() {
        let s = ramp(100, 0.1);
        let tr = decimate(&s, 2.0, 3.0, 500, 1.0);
        assert!(!tr.decimated);
        // one sample before 2.0 and one after 3.0
        assert!(tr.t[0] < 2.0 && *tr.t.last().unwrap() > 3.0);
        assert!(tr.y.iter().all(|y| y.is_some()));
    }

    #[test]
    fn decimation_keeps_extremes() {
        let mut s = ramp(100_000, 0.01);
        s.y[54_321] = 100.0;
        s.y[12_345] = -100.0;
        let tr = decimate(&s, 0.0, 1000.0, 200, 1.0);
        assert!(tr.decimated);
        assert!(tr.t.len() <= 4 * 202);
        assert!(tr.y.contains(&Some(100.0)));
        assert!(tr.y.contains(&Some(-100.0)));
        assert!(tr.t.windows(2).all(|w| w[0] <= w[1]));
    }

    #[test]
    fn gaps_break_the_line() {
        let s = Series {
            t: vec![0.0, 0.1, 0.2, 10.0, 10.1],
            y: vec![1.0; 5],
        };
        let tr = decimate(&s, 0.0, 11.0, 100, 1.0);
        assert_eq!(tr.y.iter().filter(|y| y.is_none()).count(), 1);
        assert_eq!(tr.y[3], None);
    }

    #[test]
    fn gap_threshold_from_median() {
        let s = ramp(1000, 0.1);
        assert!((gap_threshold(&s.t) - 2.0).abs() < 1e-9);
        let fast = ramp(1000, 0.001);
        assert_eq!(gap_threshold(&fast.t), 1.0);
    }
}
