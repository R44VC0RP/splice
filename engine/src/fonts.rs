use fframes::ttf_parser;
use fframes::usvgr::fontdb::{self, Database, Family, Query, Source, Stretch, Style, Weight};
use fframes::{FontFace, FontSource, FontStretch, FontStyle};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

/// Cached system font database shared across `/load`, preview `/frame`, and `/export`.
///
/// Built once at engine startup: loads macOS system/user fonts and promotes every
/// file-backed face to a shared memory mapping (`Source::SharedFile`), removing any
/// face that cannot be mapped so no `Source::File` remains and frame rendering
/// performs zero filesystem I/O.
#[derive(Debug)]
pub struct FontRegistry {
    db: Database,
    /// Lowercased family name (and common aliases) -> canonical family name in `db`.
    family_lookup: HashMap<String, String>,
    default_sans: String,
    fallback_tail: String,
}

impl FontRegistry {
    pub fn load_system() -> Self {
        let mut db = Database::new();
        db.load_system_fonts();

        // Remove LastResort (draws fallback tofu boxes) and Apple Color Emoji (bitmap-only
        // sbix tables that ttf_parser cannot outline, which would otherwise shadow vector
        // symbol fonts like Apple Symbols / Arial Unicode MS during usvgr char fallback).
        let to_remove: Vec<fontdb::ID> = db
            .faces()
            .filter(|face| {
                face.families.iter().any(|(name, _)| {
                    let lower = name.to_ascii_lowercase();
                    lower == "lastresort" || lower == "apple color emoji"
                })
            })
            .map(|face| face.id)
            .collect();
        for id in to_remove {
            db.remove_face(id);
        }

        // Convert every Source::File face to Source::SharedFile once at startup so
        // per-frame shaping/outlining/measurement never opens or reads font files.
        let mut seen_paths: HashSet<PathBuf> = HashSet::new();
        let file_reps: Vec<fontdb::ID> = db
            .faces()
            .filter_map(|face| match &face.source {
                Source::File(path) if seen_paths.insert(path.clone()) => Some(face.id),
                _ => None,
            })
            .collect();
        for id in file_reps {
            // SAFETY: macOS system font files live on the sealed read-only system volume
            // and user font files are static assets; mapping once at startup replaces
            // fontdb's own per-call mmap on every glyph lookup.
            let _ = unsafe { db.make_shared_face_data(id) };
        }

        // Drop any face that still remained Source::File (e.g. unreadable permission) so
        // frame rendering can strictly never touch the filesystem.
        let unshared: Vec<fontdb::ID> = db
            .faces()
            .filter(|face| matches!(face.source, Source::File(_)))
            .map(|face| face.id)
            .collect();
        for id in unshared {
            db.remove_face(id);
        }

        let mut family_lookup: HashMap<String, String> = HashMap::new();
        for face in db.faces() {
            for (name, _) in &face.families {
                let key = name.trim().to_lowercase();
                if !key.is_empty() {
                    family_lookup.entry(key).or_insert_with(|| name.clone());
                }
            }
        }

        let pick_first = |candidates: &[&str], fallback: &str| -> String {
            for &cand in candidates {
                if let Some(canonical) = family_lookup.get(&cand.to_lowercase()) {
                    return canonical.clone();
                }
            }
            family_lookup
                .values()
                .next()
                .cloned()
                .unwrap_or_else(|| fallback.to_string())
        };

        let default_sans = pick_first(
            &[
                "Helvetica Neue",
                "Helvetica",
                "Arial",
                "Inter",
                "SF Pro",
                "Geneva",
            ],
            "Helvetica Neue",
        );
        let default_mono = pick_first(
            &["Menlo", "SF Mono", "Monaco", "Courier New", "Courier"],
            &default_sans,
        );
        let default_serif = pick_first(
            &["Georgia", "Times New Roman", "Palatino", "Baskerville"],
            &default_sans,
        );

        db.set_sans_serif_family(&default_sans);
        db.set_monospace_family(&default_mono);
        db.set_serif_family(&default_serif);

        // Register common CSS / macOS aliases so callers can use generic names or tight
        // spellings without missing a match.
        let aliases: &[(&str, &str)] = &[
            ("sans-serif", &default_sans),
            ("sans", &default_sans),
            ("system-ui", &default_sans),
            ("-apple-system", &default_sans),
            ("blinkmacsystemfont", &default_sans),
            ("ui-sans-serif", &default_sans),
            ("helveticaneue", &default_sans),
            ("monospace", &default_mono),
            ("mono", &default_mono),
            ("ui-monospace", &default_mono),
            ("serif", &default_serif),
            ("ui-serif", &default_serif),
        ];
        for &(alias, target) in aliases {
            family_lookup
                .entry(alias.to_string())
                .or_insert_with(|| target.to_string());
        }
        // Map SF Pro / SF Mono to their installed counterparts or clean macOS equivalents.
        for alias in ["sf pro", "sf pro display", "sf pro text"] {
            if !family_lookup.contains_key(alias) {
                let target = family_lookup
                    .get("system font")
                    .cloned()
                    .unwrap_or_else(|| default_sans.clone());
                family_lookup.insert(alias.to_string(), target);
            }
        }
        if !family_lookup.contains_key("sf mono") {
            family_lookup.insert("sf mono".to_string(), default_mono.clone());
        }

        let mut tail_parts: Vec<String> = Vec::new();
        for cand in [
            default_sans.as_str(),
            "Arial Unicode MS",
            "Hiragino Sans",
            "Apple Symbols",
        ] {
            if let Some(canon) = family_lookup.get(&cand.to_lowercase()) {
                if !tail_parts.iter().any(|p| p == canon) {
                    tail_parts.push(canon.clone());
                }
            }
        }
        tail_parts.push("sans-serif".to_string());
        let fallback_tail = tail_parts.join(", ");

        Self {
            db,
            family_lookup,
            default_sans,
            fallback_tail,
        }
    }

    pub fn db(&self) -> &Database {
        &self.db
    }

    pub fn default_family(&self) -> &str {
        &self.default_sans
    }

    /// Resolves a user-provided font family string (which may be a single name, an alias,
    /// or a comma-separated CSS stack) to a canonical family name loaded in `db`.
    pub fn resolve_family(&self, requested: Option<&str>) -> String {
        if let Some(raw) = requested {
            for part in raw.split(',') {
                let cleaned = part.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                if cleaned.is_empty() {
                    continue;
                }
                let lower = cleaned.to_lowercase();
                if let Some(canon) = self.family_lookup.get(&lower) {
                    return canon.clone();
                }
                // Match compact spelling (e.g. "HelveticaNeue" -> "Helvetica Neue").
                let compact: String = lower.chars().filter(|c| !c.is_whitespace() && *c != '-' && *c != '_').collect();
                if let Some(canon) = self.family_lookup.get(&compact) {
                    return canon.clone();
                }
            }
        }
        self.default_sans.clone()
    }

    /// Formats a `font-family` SVG attribute string prioritizing `canonical` with safe fallbacks.
    pub fn svg_font_family(&self, canonical: &str) -> String {
        if self.fallback_tail.starts_with(canonical) {
            self.fallback_tail.clone()
        } else {
            format!("{canonical}, {}", self.fallback_tail)
        }
    }

    fn query_face_id(&self, family: &str, weight: u16) -> Option<fontdb::ID> {
        self.db.query(&Query {
            families: &[
                Family::Name(family),
                Family::Name(&self.default_sans),
                Family::SansSerif,
            ],
            weight: Weight(weight),
            stretch: Stretch::Normal,
            style: Style::Normal,
        })
    }

    /// Measures exact single-line text width in pixels using cached in-memory font metrics.
    /// Falls back cleanly for characters rendered via fallback fonts (CJK, symbols, emoji).
    pub fn measure_text(&self, family: &str, weight: u16, font_size: f64, text: &str) -> f64 {
        if text.is_empty() || font_size <= 0.0 {
            return 0.0;
        }
        let Some(face_id) = self.query_face_id(family, weight) else {
            return estimate_fallback_width(text, font_size);
        };
        self.db
            .with_face_data(face_id, |data, index| {
                let Ok(face) = ttf_parser::Face::parse(data, index) else {
                    return estimate_fallback_width(text, font_size);
                };
                let upm = f64::from(face.units_per_em().max(1));
                let scale = font_size / upm;
                let hmtx = face.tables().hmtx;
                let mut total = 0.0_f64;
                for ch in text.chars() {
                    if ch == '\n' || ch == '\r' {
                        continue;
                    }
                    let adv = face
                        .glyph_index(ch)
                        .and_then(|gid| hmtx.and_then(|h| h.advance(gid)))
                        .map(|a| f64::from(a) * scale)
                        .unwrap_or_else(|| estimate_char_width(ch, font_size));
                    total += adv;
                }
                total
            })
            .unwrap_or_else(|| estimate_fallback_width(text, font_size))
    }

    /// Wraps `text` into lines whose measured width does not exceed `max_width` pixels.
    /// Preserves explicit `\n` newlines and safely breaks overly long words or unspaced
    /// Unicode/CJK strings at character boundaries.
    pub fn wrap_lines(
        &self,
        family: &str,
        weight: u16,
        font_size: f64,
        text: &str,
        max_width: f64,
    ) -> Vec<String> {
        let max_w = max_width.max(font_size.max(1.0));
        let space_w = self.measure_text(family, weight, font_size, " ").max(font_size * 0.25);
        let mut out: Vec<String> = Vec::new();

        for raw_para in text.split('\n') {
            let para = raw_para.trim_end_matches('\r');
            if para.trim().is_empty() {
                out.push(String::new());
                continue;
            }

            let mut current = String::new();
            let mut current_w = 0.0_f64;

            for word in para.split_whitespace() {
                let word_w = self.measure_text(family, weight, font_size, word);
                if current.is_empty() {
                    if word_w <= max_w {
                        current.push_str(word);
                        current_w = word_w;
                    } else {
                        self.push_broken_token(
                            family,
                            weight,
                            font_size,
                            word,
                            max_w,
                            &mut out,
                            &mut current,
                            &mut current_w,
                        );
                    }
                } else if current_w + space_w + word_w <= max_w {
                    current.push(' ');
                    current.push_str(word);
                    current_w += space_w + word_w;
                } else {
                    out.push(std::mem::take(&mut current));
                    current_w = 0.0;
                    if word_w <= max_w {
                        current.push_str(word);
                        current_w = word_w;
                    } else {
                        self.push_broken_token(
                            family,
                            weight,
                            font_size,
                            word,
                            max_w,
                            &mut out,
                            &mut current,
                            &mut current_w,
                        );
                    }
                }
            }
            if !current.is_empty() {
                out.push(current);
            }
        }

        if out.is_empty() && !text.is_empty() {
            out.push(text.to_string());
        }
        out
    }

    #[allow(clippy::too_many_arguments)]
    fn push_broken_token(
        &self,
        family: &str,
        weight: u16,
        font_size: f64,
        token: &str,
        max_w: f64,
        out: &mut Vec<String>,
        current: &mut String,
        current_w: &mut f64,
    ) {
        let mut buf = [0u8; 4];
        for ch in token.chars() {
            let s = ch.encode_utf8(&mut buf);
            let cw = self.measure_text(family, weight, font_size, s);
            if !current.is_empty() && *current_w + cw > max_w {
                out.push(std::mem::take(current));
                *current_w = 0.0;
            }
            current.push(ch);
            *current_w += cw;
        }
    }

    /// Truncates a single line to fit `max_width` with a trailing `…` (Unicode-safe).
    pub fn truncate_line_ellipsis(
        &self,
        family: &str,
        weight: u16,
        font_size: f64,
        line: &str,
        max_width: f64,
    ) -> String {
        if self.measure_text(family, weight, font_size, line) <= max_width {
            return line.to_string();
        }
        let ell_w = self.measure_text(family, weight, font_size, "…");
        if ell_w >= max_width {
            return "…".to_string();
        }
        let budget = max_width - ell_w;
        let mut kept_end = 0usize;
        let mut acc = 0.0_f64;
        let mut buf = [0u8; 4];
        for (idx, ch) in line.char_indices() {
            let s = ch.encode_utf8(&mut buf);
            let cw = self.measure_text(family, weight, font_size, s);
            if acc + cw <= budget {
                acc += cw;
                kept_end = idx + ch.len_utf8();
            } else {
                break;
            }
        }
        let prefix = line[..kept_end].trim_end();
        format!("{prefix}…")
    }

    /// Wraps and fits `text` within `(max_width, max_height)`, gently stepping down
    /// `font_size` down to `min_size` if needed, and clamping overflow lines with `…`.
    #[allow(clippy::too_many_arguments)]
    pub fn fit_wrapped_text(
        &self,
        family: &str,
        weight: u16,
        base_size: f64,
        min_size: f64,
        text: &str,
        max_width: f64,
        max_height: f64,
        line_height_mult: f64,
    ) -> (f64, Vec<String>, f64) {
        let floor = min_size.min(base_size).max(8.0);
        let mut size = base_size.max(floor);

        // Try up to 8 gentle scale-down steps to fit both width and height cleanly.
        for step in 0..=8 {
            let lines = self.wrap_lines(family, weight, size, text, max_width);
            let total_h = (lines.len().max(1) as f64) * size * line_height_mult;
            let widest = lines
                .iter()
                .map(|l| self.measure_text(family, weight, size, l))
                .fold(0.0_f64, f64::max);

            if total_h <= max_height + 0.5 && widest <= max_width + 0.5 {
                return (size, lines, widest);
            }
            if step == 8 || size <= floor + 0.5 {
                let max_lines = ((max_height / (size * line_height_mult)).floor() as usize).max(1);
                let mut clamped = lines;
                if clamped.len() > max_lines {
                    clamped.truncate(max_lines);
                    if let Some(last) = clamped.last_mut() {
                        let candidate = format!("{last}…");
                        *last = self.truncate_line_ellipsis(family, weight, size, &candidate, max_width);
                    }
                } else if let Some(last) = clamped.last_mut() {
                    if self.measure_text(family, weight, size, last) > max_width {
                        *last = self.truncate_line_ellipsis(family, weight, size, last, max_width);
                    }
                }
                let final_widest = clamped
                    .iter()
                    .map(|l| self.measure_text(family, weight, size, l))
                    .fold(0.0_f64, f64::max)
                    .min(max_width);
                return (size, clamped, final_widest);
            }
            let ratio = (max_height / total_h.max(1.0)).sqrt().clamp(0.78, 0.92);
            size = (size * ratio).max(floor);
        }

        unreachable!()
    }
}

fn is_wide_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1FAFF
            | 0x20000..=0x3FFFD
    )
}

fn estimate_char_width(ch: char, font_size: f64) -> f64 {
    if ch.is_whitespace() {
        font_size * 0.28
    } else if is_wide_char(ch) {
        font_size * 1.0
    } else {
        font_size * 0.58
    }
}

fn estimate_fallback_width(text: &str, font_size: f64) -> f64 {
    text.chars()
        .filter(|&c| c != '\n' && c != '\r')
        .map(|c| estimate_char_width(c, font_size))
        .sum()
}

struct CachedFontFace {
    index: u32,
    data: Arc<dyn AsRef<[u8]> + Send + Sync>,
}

impl std::fmt::Debug for CachedFontFace {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedFontFace")
            .field("index", &self.index)
            .finish()
    }
}

impl FontFace<'_> for CachedFontFace {
    fn is_monospaced(&self) -> Option<bool> {
        let face = ttf_parser::Face::parse(self.data.as_ref().as_ref(), self.index).ok()?;
        Some(face.is_monospaced())
    }

    fn resolve_char_width(&self, font_size: usize, ch: char) -> Option<usize> {
        let face = ttf_parser::Face::parse(self.data.as_ref().as_ref(), self.index).ok()?;
        let gid = face.glyph_index(ch)?;
        let adv = face.tables().hmtx?.advance(gid)?;
        Some(font_size * usize::from(adv) / usize::from(face.units_per_em().max(1)))
    }
}

impl<'a> FontSource<'a> for FontRegistry {
    fn add_font(&mut self, _filename: String, font_data: Arc<dyn AsRef<[u8]> + Sync + Send>) {
        self.db.load_font_source(Source::Binary(font_data));
    }

    fn resolve_font(
        &'a self,
        font_name: &str,
        font_weight: u16,
        font_style: FontStyle,
        font_stretch: FontStretch,
    ) -> Option<Box<dyn FontFace<'a> + 'a>> {
        let canonical = self.resolve_family(Some(font_name));
        let font_id = self.db.query(&Query {
            families: &[
                Family::Name(&canonical),
                Family::Name(&self.default_sans),
                Family::SansSerif,
            ],
            weight: Weight(font_weight),
            style: match font_style {
                FontStyle::Normal => Style::Normal,
                FontStyle::Italic => Style::Italic,
                FontStyle::Oblique => Style::Oblique,
            },
            stretch: match font_stretch {
                FontStretch::ExtraCondensed => Stretch::ExtraCondensed,
                FontStretch::UltraCondensed => Stretch::UltraCondensed,
                FontStretch::Condensed => Stretch::Condensed,
                FontStretch::SemiCondensed => Stretch::SemiCondensed,
                FontStretch::Normal => Stretch::Normal,
                FontStretch::SemiExpanded => Stretch::SemiExpanded,
                FontStretch::Expanded => Stretch::Expanded,
                FontStretch::ExtraExpanded => Stretch::ExtraExpanded,
                FontStretch::UltraExpanded => Stretch::UltraExpanded,
            },
        })?;

        let (source, index) = self.db.face_source(font_id)?;
        let data = match source {
            Source::Binary(d) | Source::SharedFile(_, d) => d,
            Source::File(_) => return None, // Never touch FS during rendering.
        };

        Some(Box::new(CachedFontFace { index, data }))
    }
}