use crate::fonts::FontRegistry;
use crate::types::{Ease, Motion, MotionAnimation, MotionKey, MotionKind};
use fframes::Svgr;
use fframes::usvgr::svgtree::svgrtypes;

const DEFAULT_X: f64 = 0.5;
const DEFAULT_Y: f64 = 0.5;
const DEFAULT_W: f64 = 0.3;
const DEFAULT_H: f64 = 0.16;
const DEFAULT_SCALE: f64 = 1.0;
const DEFAULT_ROTATE: f64 = 0.0;
const DEFAULT_OPACITY: f64 = 1.0;

const DEFAULT_ACCENT: &str = "#38bdf8";
const DEFAULT_TEXT_COLOR: &str = "#ffffff";
const DEFAULT_PLATE_BG: &str = "#0b0d12";

#[derive(Debug, Clone, Copy)]
pub struct PreparedKey {
    pub at: f64,
    pub ease: Ease,
    pub value: f64,
}

#[derive(Debug, Clone)]
pub struct PropTrack {
    pub base: f64,
    pub keys: Vec<PreparedKey>,
}

impl PropTrack {
    fn from_keys(base: f64, sorted_keys: &[&MotionKey], get: impl Fn(&MotionKey) -> Option<f64>) -> Self {
        let mut keys = Vec::new();
        for key in sorted_keys {
            if let Some(val) = get(key) {
                if val.is_finite() {
                    keys.push(PreparedKey {
                        at: key.at,
                        ease: key.ease.unwrap_or_default(),
                        value: val,
                    });
                }
            }
        }
        Self { base, keys }
    }

    pub fn sample(&self, rel_frame: f64) -> f64 {
        if self.keys.is_empty() {
            return self.base;
        }
        let mut prev_t = 0.0_f64;
        let mut prev_v = self.base;
        for k in &self.keys {
            if k.at <= 0.0 {
                prev_t = k.at;
                prev_v = k.value;
                continue;
            }
            if rel_frame < k.at {
                if k.ease == Ease::Hold {
                    return prev_v;
                }
                let span = k.at - prev_t;
                if span <= 0.0 {
                    return k.value;
                }
                let u = ((rel_frame - prev_t) / span).clamp(0.0, 1.0);
                let e = eval_ease(k.ease, u);
                return prev_v + (k.value - prev_v) * e;
            }
            prev_t = k.at;
            prev_v = k.value;
        }
        prev_v
    }
}

#[derive(Debug, Clone)]
pub struct SanitizedColor {
    pub svg: String,
    pub alpha: f64,
}

#[derive(Debug, Clone)]
pub struct PreparedMotion {
    pub index: usize,
    pub kind: MotionKind,
    pub start: usize,
    pub dur: usize,
    pub end: usize,
    pub x: PropTrack,
    pub y: PropTrack,
    pub w: PropTrack,
    pub h: PropTrack,
    pub scale: PropTrack,
    pub rotate: PropTrack,
    pub opacity: PropTrack,
    pub has_explicit_w: bool,
    pub has_explicit_h: bool,
    pub text: Option<String>,
    pub subtitle: Option<String>,
    pub color: Option<SanitizedColor>,
    pub background: Option<SanitizedColor>,
    pub accent: Option<SanitizedColor>,
    pub font_canonical: String,
    pub font_svg: String,
    pub size: Option<f64>,
    pub weight: Option<u16>,
    pub radius: Option<f64>,
    pub stroke: Option<f64>,
    pub dim: Option<f64>,
    pub enter: Option<f64>,
    pub exit: Option<f64>,
    pub animation: Option<MotionAnimation>,
}

impl PreparedMotion {
    pub fn from_raw(index: usize, m: &Motion, fonts: &FontRegistry) -> Option<Self> {
        if m.hidden.unwrap_or(false) {
            return None;
        }
        let dur = m.dur_u();
        if dur == 0 {
            return None;
        }
        let start = m.start_u();
        let end = m.end_u();

        // Stable sort keyframes by `at` ascending (ignore non-finite timestamps).
        let mut sorted_keys: Vec<&MotionKey> = m.keys.iter().filter(|k| k.at.is_finite()).collect();
        sorted_keys.sort_by(|a, b| a.at.total_cmp(&b.at));

        let finite = |v: Option<f64>, def: f64| v.filter(|x| x.is_finite()).unwrap_or(def);

        let x = PropTrack::from_keys(finite(m.x, DEFAULT_X), &sorted_keys, |k| k.x);
        let y = PropTrack::from_keys(finite(m.y, DEFAULT_Y), &sorted_keys, |k| k.y);
        let w = PropTrack::from_keys(finite(m.w, DEFAULT_W), &sorted_keys, |k| k.w);
        let h = PropTrack::from_keys(finite(m.h, DEFAULT_H), &sorted_keys, |k| k.h);
        let scale = PropTrack::from_keys(finite(m.scale, DEFAULT_SCALE), &sorted_keys, |k| k.scale);
        let rotate = PropTrack::from_keys(finite(m.rotate, DEFAULT_ROTATE), &sorted_keys, |k| k.rotate);
        let opacity = PropTrack::from_keys(finite(m.opacity, DEFAULT_OPACITY), &sorted_keys, |k| k.opacity);

        let has_explicit_w = m.w.is_some_and(f64::is_finite) || !w.keys.is_empty();
        let has_explicit_h = m.h.is_some_and(f64::is_finite) || !h.keys.is_empty();

        let font_canonical = fonts.resolve_family(m.font.as_deref());
        let font_svg = fonts.svg_font_family(&font_canonical);

        let weight = m
            .weight
            .filter(|v| v.is_finite())
            .map(|v| snap_weight(v.round().clamp(100.0, 900.0) as u16));

        Some(Self {
            index,
            kind: m.kind,
            start,
            dur,
            end,
            x,
            y,
            w,
            h,
            scale,
            rotate,
            opacity,
            has_explicit_w,
            has_explicit_h,
            text: m.text.clone(),
            subtitle: m.subtitle.clone(),
            color: sanitize_color(m.color.as_deref()),
            background: sanitize_color(m.background.as_deref()),
            accent: sanitize_color(m.accent.as_deref()),
            font_canonical,
            font_svg,
            size: m.size.filter(|v| v.is_finite()).map(|v| v.clamp(1.0, 2000.0)),
            weight,
            radius: m.radius.filter(|v| v.is_finite()).map(|v| v.clamp(0.0, 2000.0)),
            stroke: m.stroke.filter(|v| v.is_finite()).map(|v| v.clamp(0.0, 2000.0)),
            dim: m.dim.filter(|v| v.is_finite()).map(|v| v.clamp(0.0, 1.0)),
            enter: m.enter.filter(|v| v.is_finite()).map(|v| v.max(0.0)),
            exit: m.exit.filter(|v| v.is_finite()).map(|v| v.max(0.0)),
            animation: m.animation,
        })
    }

    #[inline]
    pub fn is_active(&self, frame_index: usize) -> bool {
        self.start <= frame_index && frame_index < self.end
    }
}

#[derive(Debug, Clone, Copy)]
struct EvaluatedPose {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    scale: f64,
    rotate: f64,
    opacity: f64,
}

impl EvaluatedPose {
    fn sample(layer: &PreparedMotion, rel_frame: f64) -> Self {
        Self {
            x: layer.x.sample(rel_frame),
            y: layer.y.sample(rel_frame),
            w: layer.w.sample(rel_frame).clamp(0.0, 100.0),
            h: layer.h.sample(rel_frame).clamp(0.0, 100.0),
            scale: layer.scale.sample(rel_frame).clamp(0.0, 100.0),
            rotate: layer.rotate.sample(rel_frame),
            opacity: layer.opacity.sample(rel_frame).clamp(0.0, 1.0),
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct EnterExitEffect {
    opacity_mult: f64,
    dx_px: f64,
    dy_px: f64,
    scale_mult: f64,
    type_progress: Option<f64>,
}

fn eval_ease(ease: Ease, u: f64) -> f64 {
    let t = u.clamp(0.0, 1.0);
    match ease {
        Ease::Linear => t,
        Ease::Hold => if t >= 1.0 { 1.0 } else { 0.0 },
        Ease::In => t * t * t,
        Ease::Out => {
            let inv = 1.0 - t;
            1.0 - inv * inv * inv
        }
        Ease::Smooth => {
            if t < 0.5 {
                4.0 * t * t * t
            } else {
                let f = -2.0 * t + 2.0;
                1.0 - (f * f * f) * 0.5
            }
        }
        Ease::Spring => {
            if t <= 0.0 {
                return 0.0;
            }
            if t >= 1.0 {
                return 1.0;
            }
            // Underdamped harmonic spring normalized to start at 0 and land cleanly at 1
            // with ~8.5% editorial overshoot.
            const DECAY: f64 = 6.5;
            const OMEGA: f64 = 8.5;
            let raw = |s: f64| {
                1.0 - (-DECAY * s).exp() * ((OMEGA * s).cos() + (DECAY / OMEGA) * (OMEGA * s).sin())
            };
            let end_val = raw(1.0);
            if end_val.abs() > 1e-6 {
                raw(t) / end_val
            } else {
                t
            }
        }
    }
}

fn eval_enter_exit(layer: &PreparedMotion, rel_frame: usize, fps: f64, dp: f64) -> EnterExitEffect {
    let anim = layer.animation.unwrap_or(MotionAnimation::Fade);
    let is_text_kind = matches!(
        layer.kind,
        MotionKind::Title | MotionKind::LowerThird | MotionKind::Caption | MotionKind::Progress
    );

    // If an explicit non-fade animation is set without `enter`, provide a clean default duration.
    let enter_f = match layer.enter {
        Some(v) => v,
        None => match layer.animation {
            Some(MotionAnimation::Rise | MotionAnimation::Pop | MotionAnimation::Slide) => {
                (fps * 0.35).round().clamp(1.0, (layer.dur as f64 * 0.5).max(1.0))
            }
            Some(MotionAnimation::Type) if is_text_kind => {
                let chars = layer.text.as_deref().map_or(0, |s| s.chars().count())
                    + layer.subtitle.as_deref().map_or(0, |s| s.chars().count());
                let est = ((chars as f64) * 1.5).max(fps * 0.4);
                est.clamp(1.0, layer.dur as f64)
            }
            _ => 0.0,
        },
    };
    let exit_f = layer.exit.unwrap_or(0.0);

    let u_in = if enter_f > 0.0 {
        ((rel_frame as f64) / enter_f).clamp(0.0, 1.0)
    } else {
        1.0
    };

    let frames_left = layer.dur.saturating_sub(1).saturating_sub(rel_frame) as f64;
    let u_out = if exit_f > 0.0 {
        (frames_left / exit_f).clamp(0.0, 1.0)
    } else {
        1.0
    };

    let fade_in = if enter_f > 0.0 {
        eval_ease(Ease::Smooth, u_in)
    } else {
        1.0
    };
    let fade_out = if exit_f > 0.0 {
        eval_ease(Ease::Smooth, u_out)
    } else {
        1.0
    };

    let motion_in = eval_ease(Ease::Out, u_in);
    let motion_out = eval_ease(Ease::In, 1.0 - u_out);

    match anim {
        MotionAnimation::Fade => EnterExitEffect {
            opacity_mult: fade_in * fade_out,
            dx_px: 0.0,
            dy_px: 0.0,
            scale_mult: 1.0,
            type_progress: None,
        },
        MotionAnimation::Rise => EnterExitEffect {
            opacity_mult: fade_in * fade_out,
            dx_px: 0.0,
            dy_px: 30.0 * dp * (1.0 - motion_in) - 18.0 * dp * motion_out,
            scale_mult: 1.0,
            type_progress: None,
        },
        MotionAnimation::Pop => {
            let enter_scale = if enter_f > 0.0 {
                0.78 + 0.22 * eval_ease(Ease::Spring, u_in)
            } else {
                1.0
            };
            let exit_scale = if exit_f > 0.0 {
                1.0 - 0.14 * motion_out
            } else {
                1.0
            };
            EnterExitEffect {
                opacity_mult: fade_in * fade_out,
                dx_px: 0.0,
                dy_px: 0.0,
                scale_mult: (enter_scale * exit_scale).max(0.001),
                type_progress: None,
            }
        }
        MotionAnimation::Slide => EnterExitEffect {
            opacity_mult: fade_in * fade_out,
            dx_px: -56.0 * dp * (1.0 - motion_in) - 32.0 * dp * motion_out,
            dy_px: 0.0,
            scale_mult: 1.0,
            type_progress: None,
        },
        MotionAnimation::Type if is_text_kind => {
            let tp = if enter_f > 0.0 {
                let denom = if enter_f >= layer.dur as f64 {
                    (layer.dur.saturating_sub(1)).max(1) as f64
                } else {
                    enter_f
                };
                ((rel_frame as f64) / denom).clamp(0.0, 1.0)
            } else {
                1.0
            };
            // Keep characters crisp while typing (fast 2-frame settle on plate, full fade on exit).
            let type_fade_in = if enter_f >= 4.0 {
                ((rel_frame as f64 + 1.0) / 3.0).clamp(0.0, 1.0)
            } else {
                1.0
            };
            EnterExitEffect {
                opacity_mult: type_fade_in * fade_out,
                dx_px: 0.0,
                dy_px: 0.0,
                scale_mult: 1.0,
                type_progress: Some(tp),
            }
        }
        MotionAnimation::Type => EnterExitEffect {
            opacity_mult: fade_in * fade_out,
            dx_px: 0.0,
            dy_px: 0.0,
            scale_mult: 1.0,
            type_progress: None,
        },
    }
}

/// Applies all active `camera` layers in array order to the composited media stack.
/// Each camera transforms around normalized focal point `(x, y)` so that point stays
/// fixed (at `scale == 1, rotate == 0`, the image is completely unchanged).
pub fn apply_cameras<'a>(
    mut media_layers: Vec<Svgr<'a>>,
    cameras: &[PreparedMotion],
    frame_index: usize,
    w: usize,
    h: usize,
    fps: f64,
) -> Vec<Svgr<'a>> {
    if media_layers.is_empty() {
        return media_layers;
    }
    let wf = w as f64;
    let hf = h as f64;
    let dp = hf / 1080.0;

    for cam in cameras {
        if !cam.is_active(frame_index) {
            continue;
        }
        let rel = frame_index - cam.start;
        let pose = EvaluatedPose::sample(cam, rel as f64);
        let fx_anim = eval_enter_exit(cam, rel, fps, dp);

        let eff_opacity = (pose.opacity * fx_anim.opacity_mult).clamp(0.0, 1.0);
        let eff_scale = (pose.scale * fx_anim.scale_mult).max(0.0);

        if eff_opacity <= 0.0001 || eff_scale <= 0.0001 {
            return Vec::new();
        }

        let fx = pose.x * wf;
        let fy = pose.y * hf;
        let mat = camera_matrix(fx, fy, eff_scale, pose.rotate, fx_anim.dx_px, fx_anim.dy_px);
        let is_identity = (mat.a - 1.0).abs() < 1e-6
            && mat.b.abs() < 1e-6
            && mat.c.abs() < 1e-6
            && (mat.d - 1.0).abs() < 1e-6
            && mat.e.abs() < 1e-6
            && mat.f.abs() < 1e-6;

        if is_identity && eff_opacity >= 0.9999 {
            continue;
        }

        let children = media_layers;
        let wrapped = if is_identity {
            fframes::svgr!(
                <g opacity={eff_opacity}>
                    {children}
                </g>
            )
        } else if eff_opacity >= 0.9999 {
            fframes::svgr!(
                <g transform={SvgAttributeValue::Transform(mat)}>
                    {children}
                </g>
            )
        } else {
            fframes::svgr!(
                <g transform={SvgAttributeValue::Transform(mat)} opacity={eff_opacity}>
                    {children}
                </g>
            )
        };
        media_layers = vec![wrapped];
    }

    media_layers
}

/// Renders all active non-camera motion layers in bottom-to-top array order.
pub fn render_graphics<'a>(
    graphics: &[PreparedMotion],
    frame_index: usize,
    w: usize,
    h: usize,
    fps: f64,
    fonts: &FontRegistry,
) -> Vec<Svgr<'a>> {
    let mut out = Vec::new();
    let wf = w as f64;
    let hf = h as f64;
    let dp = hf / 1080.0;

    for layer in graphics {
        if !layer.is_active(frame_index) {
            continue;
        }
        let rel = frame_index - layer.start;
        let pose = EvaluatedPose::sample(layer, rel as f64);
        let anim = eval_enter_exit(layer, rel, fps, dp);

        let eff_opacity = (pose.opacity * anim.opacity_mult).clamp(0.0, 1.0);
        let eff_scale = (pose.scale * anim.scale_mult).max(0.0);

        if eff_opacity <= 0.0005 || eff_scale <= 0.0005 {
            continue;
        }

        let cx = pose.x * wf + anim.dx_px;
        let cy = pose.y * hf + anim.dy_px;
        let bw = pose.w * wf;
        let bh = pose.h * hf;

        let node = match layer.kind {
            MotionKind::Title => {
                render_title(layer, cx, cy, bw, bh, wf, hf, dp, pose.rotate, eff_scale, eff_opacity, anim.type_progress, fonts)
            }
            MotionKind::LowerThird => {
                render_lower_third(layer, cx, cy, bw, bh, wf, hf, dp, pose.rotate, eff_scale, eff_opacity, anim.type_progress, fonts)
            }
            MotionKind::Caption => {
                render_caption(layer, cx, cy, bw, bh, wf, hf, dp, pose.rotate, eff_scale, eff_opacity, anim.type_progress, fonts)
            }
            MotionKind::Spotlight => {
                render_spotlight(layer, cx, cy, bw, bh, wf, hf, dp, pose.rotate, eff_scale, eff_opacity)
            }
            MotionKind::Box => {
                render_box(layer, cx, cy, bw, bh, dp, pose.rotate, eff_scale, eff_opacity, fonts)
            }
            MotionKind::Ring => {
                render_ring(layer, cx, cy, bw, bh, dp, pose.rotate, eff_scale, eff_opacity)
            }
            MotionKind::Arrow => {
                render_arrow(layer, cx, cy, bw, bh, dp, pose.rotate, eff_scale, eff_opacity)
            }
            MotionKind::Matte => {
                render_matte(layer, cx, cy, bw, bh, dp, pose.rotate, eff_scale, eff_opacity)
            }
            MotionKind::Progress => {
                render_progress(layer, rel, cx, cy, bw, bh, dp, pose.rotate, eff_scale, eff_opacity, anim.type_progress, fonts)
            }
            MotionKind::Camera => Svgr::empty(),
        };
        out.push(node);
    }

    out
}

/// Camera matrix: `T(fx + dx, fy + dy) * R(rotate_deg) * S(scale, scale) * T(-fx, -fy)`.
/// Keeps focal point `(fx, fy)` fixed under scale and rotation; at `scale = 1, rotate = 0, dx = dy = 0`,
/// this is the exact identity matrix regardless of `(fx, fy)`.
fn camera_matrix(
    fx: f64,
    fy: f64,
    scale: f64,
    rotate_deg: f64,
    dx: f64,
    dy: f64,
) -> svgrtypes::Transform {
    let rad = rotate_deg.to_radians();
    let cos = rad.cos();
    let sin = rad.sin();
    let a = scale * cos;
    let b = scale * sin;
    let c = -scale * sin;
    let d = scale * cos;
    let e = fx + dx - (a * fx + c * fy);
    let f = fy + dy - (b * fx + d * fy);
    svgrtypes::Transform { a, b, c, d, e, f }
}

/// Layer transform placing local `(0, 0)` at `(cx, cy)` with clockwise rotation and scale.
fn center_transform(cx: f64, cy: f64, rotate_deg: f64, scale: f64) -> svgrtypes::Transform {
    let rad = rotate_deg.to_radians();
    let cos = rad.cos();
    let sin = rad.sin();
    svgrtypes::Transform {
        a: scale * cos,
        b: scale * sin,
        c: -scale * sin,
        d: scale * cos,
        e: cx,
        f: cy,
    }
}

fn snap_weight(w: u16) -> u16 {
    (((w as f64 / 100.0).round() as u16) * 100).clamp(100, 900)
}

fn weight_svg_str(w: u16) -> &'static str {
    match snap_weight(w) {
        100 => "100",
        200 => "200",
        300 => "300",
        400 => "400",
        500 => "500",
        600 => "600",
        700 => "700",
        800 => "800",
        _ => "900",
    }
}

fn color_or<'a>(c: &'a Option<SanitizedColor>, fallback: &'a str) -> (&'a str, f64) {
    match c {
        Some(sc) => (sc.svg.as_str(), sc.alpha),
        None => (fallback, 1.0),
    }
}

fn slice_lines_for_type(lines: &[String], budget: &mut usize) -> Vec<String> {
    lines
        .iter()
        .map(|line| {
            if *budget == 0 {
                return String::new();
            }
            let count = line.chars().count();
            if count <= *budget {
                *budget -= count;
                line.clone()
            } else {
                let take = *budget;
                *budget = 0;
                line.chars().take(take).collect()
            }
        })
        .collect()
}

fn count_lines_chars(lines: &[String]) -> usize {
    lines.iter().map(|l| l.chars().count()).sum()
}

fn type_budget(tp: f64, total_chars: usize) -> usize {
    if total_chars == 0 || tp <= 0.0 {
        0
    } else if tp >= 1.0 {
        total_chars
    } else {
        ((tp * total_chars as f64).round() as usize).min(total_chars)
    }
}

#[allow(clippy::too_many_arguments)]
fn render_text_lines<'a>(
    lines: &[String],
    x: f64,
    first_y: f64,
    line_step: f64,
    anchor: &'static str,
    font_svg: &str,
    font_size: f64,
    weight: u16,
    fill: &str,
    opacity: f64,
    shadow: bool,
    dp: f64,
) -> Vec<Svgr<'a>> {
    let mut nodes = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        let y = first_y + (i as f64) * line_step;
        if shadow {
            let shadow_op = (opacity * 0.48).clamp(0.0, 1.0);
            let sy = y + (3.0 * dp).max(1.0);
            nodes.push(fframes::svgr!(
                <text
                    x={x}
                    y={sy}
                    fill="#000000"
                    fill-opacity={shadow_op}
                    font-family={font_svg.to_string()}
                    font-size={font_size}
                    font-weight={weight_svg_str(weight)}
                    text-anchor={anchor}
                    dominant-baseline="central"
                >
                    {line.clone()}
                </text>
            ));
        }
        nodes.push(fframes::svgr!(
            <text
                x={x}
                y={y}
                fill={fill.to_string()}
                fill-opacity={opacity}
                font-family={font_svg.to_string()}
                font-size={font_size}
                font-weight={weight_svg_str(weight)}
                text-anchor={anchor}
                dominant-baseline="central"
            >
                {line.clone()}
            </text>
        ));
    }
    nodes
}

#[allow(clippy::too_many_arguments)]
fn render_title<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    wf: f64,
    hf: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
    type_progress: Option<f64>,
    fonts: &FontRegistry,
) -> Svgr<'a> {
    let raw_text = layer.text.as_deref().unwrap_or("").trim();
    let raw_sub = layer.subtitle.as_deref().unwrap_or("").trim();
    let show_plate = layer.background.is_some() || layer.dim.is_some_and(|d| d > 0.001);

    if raw_text.is_empty() && raw_sub.is_empty() && !show_plate {
        return Svgr::empty();
    }

    let (fg, fg_a) = color_or(&layer.color, DEFAULT_TEXT_COLOR);
    let base_size = layer.size.unwrap_or(84.0) * dp;
    let weight = layer.weight.unwrap_or(700);
    let sub_base_size = (base_size * 0.44).max(20.0 * dp);
    let sub_weight = weight.saturating_sub(200).clamp(300, 600);

    let pad_x = if show_plate { 44.0 * dp } else { 16.0 * dp };
    let pad_y = if show_plate { 30.0 * dp } else { 12.0 * dp };
    let max_text_w = if layer.has_explicit_w {
        (bw - pad_x * 2.0).max(base_size * 1.5)
    } else {
        (wf * 0.84 - pad_x * 2.0).max(base_size * 2.0)
    };
    let max_block_h = if layer.has_explicit_h {
        (bh - pad_y * 2.0).max(base_size * 1.1)
    } else {
        hf * 0.78
    };

    let has_sub = !raw_sub.is_empty();
    let title_budget_h = if has_sub { max_block_h * 0.68 } else { max_block_h };
    let (title_size, full_title_lines, title_w) = if !raw_text.is_empty() {
        fonts.fit_wrapped_text(
            &layer.font_canonical,
            weight,
            base_size,
            (18.0 * dp).min(base_size),
            raw_text,
            max_text_w,
            title_budget_h,
            1.14,
        )
    } else {
        (base_size, Vec::new(), 0.0)
    };

    let title_lh = title_size * 1.14;
    let title_h = (full_title_lines.len() as f64) * title_lh;
    let accent_bar_gap = if layer.accent.is_some() && (!raw_text.is_empty() || has_sub) {
        16.0 * dp
    } else {
        0.0
    };
    let sub_gap = if !raw_text.is_empty() && has_sub {
        (title_size * 0.24).max(12.0 * dp) + accent_bar_gap
    } else {
        0.0
    };

    let (sub_size, full_sub_lines, sub_w) = if has_sub {
        let sub_budget_h = (max_block_h - title_h - sub_gap).max(sub_base_size * 1.15);
        fonts.fit_wrapped_text(
            &layer.font_canonical,
            sub_weight,
            sub_base_size.min(title_size * 0.65),
            (14.0 * dp).min(sub_base_size),
            raw_sub,
            max_text_w,
            sub_budget_h,
            1.24,
        )
    } else {
        (sub_base_size, Vec::new(), 0.0)
    };
    let sub_lh = sub_size * 1.24;
    let sub_h = (full_sub_lines.len() as f64) * sub_lh;

    let accent_only_bar = layer.accent.is_some() && !has_sub && !raw_text.is_empty();
    let trailing_bar_h = if accent_only_bar { 22.0 * dp } else { 0.0 };
    let total_content_h = title_h + sub_gap + sub_h + trailing_bar_h;
    let content_w = title_w.max(sub_w);

    let (draw_title_lines, draw_sub_lines) = if let Some(tp) = type_progress {
        let total_chars = count_lines_chars(&full_title_lines) + count_lines_chars(&full_sub_lines);
        let mut budget = type_budget(tp, total_chars);
        let t = slice_lines_for_type(&full_title_lines, &mut budget);
        let s = slice_lines_for_type(&full_sub_lines, &mut budget);
        (t, s)
    } else {
        (full_title_lines, full_sub_lines)
    };

    let mut children: Vec<Svgr<'a>> = Vec::new();

    if show_plate {
        let (bg, bg_a) = color_or(&layer.background, DEFAULT_PLATE_BG);
        let plate_alpha = (layer.dim.unwrap_or(0.76) * bg_a).clamp(0.0, 1.0);
        let plate_w = if layer.has_explicit_w {
            bw.max(4.0)
        } else {
            (content_w + pad_x * 2.0).clamp((120.0 * dp).min(wf), wf * 0.92)
        };
        let plate_h = if layer.has_explicit_h {
            bh.max(4.0)
        } else {
            (total_content_h + pad_y * 2.0).max(60.0 * dp)
        };
        let r = layer
            .radius
            .map(|v| v * dp)
            .unwrap_or(18.0 * dp)
            .min(plate_w * 0.5)
            .min(plate_h * 0.5);

        // Subtle depth shadow behind plate
        children.push(fframes::svgr!(
            <rect
                x={-plate_w * 0.5}
                y={-plate_h * 0.5 + 6.0 * dp}
                width={plate_w}
                height={plate_h}
                rx={r}
                ry={r}
                fill="#000000"
                fill-opacity={0.26 * plate_alpha}
            />
        ));
        children.push(fframes::svgr!(
            <rect
                x={-plate_w * 0.5}
                y={-plate_h * 0.5}
                width={plate_w}
                height={plate_h}
                rx={r}
                ry={r}
                fill={bg.to_string()}
                fill-opacity={plate_alpha}
                stroke="#ffffff"
                stroke-opacity={0.14 * plate_alpha}
                stroke-width={(1.5 * dp).max(0.75)}
            />
        ));
    }

    let top_y = -total_content_h * 0.5;
    let use_shadow = !show_plate;

    if !draw_title_lines.is_empty() {
        let first_y = top_y + title_lh * 0.5;
        children.extend(render_text_lines(
            &draw_title_lines,
            0.0,
            first_y,
            title_lh,
            "middle",
            &layer.font_svg,
            title_size,
            weight,
            fg,
            fg_a,
            use_shadow,
            dp,
        ));
    }

    if let Some(ref acc) = layer.accent {
        if !raw_text.is_empty() {
            let bar_w = (content_w * 0.34).clamp(48.0 * dp, 128.0 * dp);
            let bar_h = (4.0 * dp).max(1.5);
            let bar_y = if has_sub {
                top_y + title_h + sub_gap * 0.5 - bar_h * 0.5
            } else {
                top_y + title_h + 12.0 * dp
            };
            children.push(fframes::svgr!(
                <rect
                    x={-bar_w * 0.5}
                    y={bar_y}
                    width={bar_w}
                    height={bar_h}
                    rx={bar_h * 0.5}
                    ry={bar_h * 0.5}
                    fill={acc.svg.clone()}
                    fill-opacity={acc.alpha}
                />
            ));
        }
    }

    if !draw_sub_lines.is_empty() {
        let sub_first_y = top_y + title_h + sub_gap + sub_lh * 0.5;
        children.extend(render_text_lines(
            &draw_sub_lines,
            0.0,
            sub_first_y,
            sub_lh,
            "middle",
            &layer.font_svg,
            sub_size,
            sub_weight,
            fg,
            (fg_a * 0.80).clamp(0.0, 1.0),
            use_shadow,
            dp,
        ));
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_lower_third<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    wf: f64,
    hf: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
    type_progress: Option<f64>,
    fonts: &FontRegistry,
) -> Svgr<'a> {
    let raw_text = layer.text.as_deref().unwrap_or("").trim();
    let raw_sub = layer.subtitle.as_deref().unwrap_or("").trim();
    let has_sub = !raw_sub.is_empty();

    let (fg, fg_a) = color_or(&layer.color, DEFAULT_TEXT_COLOR);
    let (bg, bg_a) = color_or(&layer.background, DEFAULT_PLATE_BG);
    let (acc, acc_a) = color_or(&layer.accent, DEFAULT_ACCENT);

    let plate_alpha = (layer.dim.unwrap_or(0.86) * bg_a).clamp(0.0, 1.0);
    let base_size = layer.size.unwrap_or(40.0) * dp;
    let weight = layer.weight.unwrap_or(700);
    let sub_base_size = (base_size * 0.60).max(17.0 * dp);
    let sub_weight = 500u16;

    let accent_inset_x = 14.0 * dp;
    let accent_w = 5.0 * dp;
    let pad_left = accent_inset_x + accent_w + 18.0 * dp;
    let pad_right = 28.0 * dp;
    let pad_y = 18.0 * dp;

    let max_card_w = if layer.has_explicit_w {
        bw.max(pad_left + pad_right + 20.0 * dp)
    } else {
        (wf * 0.64).max(bw)
    };
    let max_text_w = (max_card_w - pad_left - pad_right).max(base_size * 2.0);
    let max_block_h = if layer.has_explicit_h {
        (bh - pad_y * 2.0).max(base_size * 1.15)
    } else {
        hf * 0.36
    };

    let title_budget_h = if has_sub { max_block_h * 0.64 } else { max_block_h };
    let (title_size, full_title_lines, title_w) = if !raw_text.is_empty() {
        fonts.fit_wrapped_text(
            &layer.font_canonical,
            weight,
            base_size,
            (16.0 * dp).min(base_size),
            raw_text,
            max_text_w,
            title_budget_h,
            1.16,
        )
    } else {
        (base_size, Vec::new(), 0.0)
    };
    let title_lh = title_size * 1.16;
    let title_h = (full_title_lines.len() as f64) * title_lh;

    let sub_gap = if !raw_text.is_empty() && has_sub {
        (title_size * 0.16).max(5.0 * dp)
    } else {
        0.0
    };
    let (sub_size, full_sub_lines, sub_w) = if has_sub {
        let sub_budget_h = (max_block_h - title_h - sub_gap).max(sub_base_size * 1.15);
        fonts.fit_wrapped_text(
            &layer.font_canonical,
            sub_weight,
            sub_base_size.min(title_size * 0.72),
            (13.0 * dp).min(sub_base_size),
            raw_sub,
            max_text_w,
            sub_budget_h,
            1.22,
        )
    } else {
        (sub_base_size, Vec::new(), 0.0)
    };
    let sub_lh = sub_size * 1.22;
    let sub_h = (full_sub_lines.len() as f64) * sub_lh;

    let content_w = title_w.max(sub_w);
    let content_h = (title_h + sub_gap + sub_h).max(base_size * 1.15);

    let card_w = if layer.has_explicit_w {
        bw.max(8.0)
    } else {
        (content_w + pad_left + pad_right).clamp(bw.min(max_card_w), max_card_w)
    };
    let card_h = if layer.has_explicit_h {
        bh.max(8.0)
    } else {
        (content_h + pad_y * 2.0).max(base_size * 1.85)
    };
    let r = layer
        .radius
        .map(|v| v * dp)
        .unwrap_or(12.0 * dp)
        .min(card_w * 0.5)
        .min(card_h * 0.5);

    let (draw_title_lines, draw_sub_lines) = if let Some(tp) = type_progress {
        let total_chars = count_lines_chars(&full_title_lines) + count_lines_chars(&full_sub_lines);
        let mut budget = type_budget(tp, total_chars);
        let t = slice_lines_for_type(&full_title_lines, &mut budget);
        let s = slice_lines_for_type(&full_sub_lines, &mut budget);
        (t, s)
    } else {
        (full_title_lines, full_sub_lines)
    };

    let mut children: Vec<Svgr<'a>> = Vec::new();
    let left_x = -card_w * 0.5;
    let top_y = -card_h * 0.5;

    if plate_alpha > 0.001 {
        children.push(fframes::svgr!(
            <rect
                x={left_x}
                y={top_y + 5.0 * dp}
                width={card_w}
                height={card_h}
                rx={r}
                ry={r}
                fill="#000000"
                fill-opacity={0.30 * plate_alpha}
            />
        ));
        children.push(fframes::svgr!(
            <rect
                x={left_x}
                y={top_y}
                width={card_w}
                height={card_h}
                rx={r}
                ry={r}
                fill={bg.to_string()}
                fill-opacity={plate_alpha}
                stroke="#ffffff"
                stroke-opacity={0.12 * plate_alpha}
                stroke-width={(1.25 * dp).max(0.75)}
            />
        ));
    }

    // Crisp left vertical accent bar
    let bar_h = (card_h - 24.0 * dp).max((card_h * 0.55).max(4.0));
    let bar_r = (accent_w * 0.5).min(bar_h * 0.5);
    children.push(fframes::svgr!(
        <rect
            x={left_x + accent_inset_x}
            y={-bar_h * 0.5}
            width={accent_w}
            height={bar_h}
            rx={bar_r}
            ry={bar_r}
            fill={acc.to_string()}
            fill-opacity={acc_a}
        />
    ));

    let text_x = left_x + pad_left;
    let block_top = -(title_h + sub_gap + sub_h) * 0.5;
    let use_shadow = plate_alpha < 0.25;

    if !draw_title_lines.is_empty() {
        children.extend(render_text_lines(
            &draw_title_lines,
            text_x,
            block_top + title_lh * 0.5,
            title_lh,
            "start",
            &layer.font_svg,
            title_size,
            weight,
            fg,
            fg_a,
            use_shadow,
            dp,
        ));
    }
    if !draw_sub_lines.is_empty() {
        children.extend(render_text_lines(
            &draw_sub_lines,
            text_x,
            block_top + title_h + sub_gap + sub_lh * 0.5,
            sub_lh,
            "start",
            &layer.font_svg,
            sub_size,
            sub_weight,
            fg,
            (fg_a * 0.76).clamp(0.0, 1.0),
            use_shadow,
            dp,
        ));
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_caption<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    wf: f64,
    hf: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
    type_progress: Option<f64>,
    fonts: &FontRegistry,
) -> Svgr<'a> {
    let raw_text = layer.text.as_deref().unwrap_or("").trim();
    let raw_sub = layer.subtitle.as_deref().unwrap_or("").trim();
    let combined = if raw_text.is_empty() {
        raw_sub.to_string()
    } else if raw_sub.is_empty() {
        raw_text.to_string()
    } else {
        format!("{raw_text}\n{raw_sub}")
    };
    if combined.is_empty() {
        return Svgr::empty();
    }

    let (fg, fg_a) = color_or(&layer.color, DEFAULT_TEXT_COLOR);
    let (bg, bg_a) = color_or(&layer.background, "#090a0e");
    let plate_alpha = (layer.dim.unwrap_or(0.78) * bg_a).clamp(0.0, 1.0);

    let base_size = layer.size.unwrap_or(42.0) * dp;
    let weight = layer.weight.unwrap_or(600);
    let pad_x = 26.0 * dp;
    let pad_y = 14.0 * dp;

    let max_text_w = if layer.has_explicit_w {
        (bw - pad_x * 2.0).max(base_size * 1.5)
    } else {
        (wf * 0.78 - pad_x * 2.0).max(base_size * 2.0)
    };
    let max_text_h = if layer.has_explicit_h {
        (bh - pad_y * 2.0).max(base_size * 1.15)
    } else {
        hf * 0.42
    };

    let (font_size, full_lines, widest) = fonts.fit_wrapped_text(
        &layer.font_canonical,
        weight,
        base_size,
        (16.0 * dp).min(base_size),
        &combined,
        max_text_w,
        max_text_h,
        1.22,
    );
    let lh = font_size * 1.22;
    let text_h = (full_lines.len().max(1) as f64) * lh;

    let draw_lines = if let Some(tp) = type_progress {
        let mut budget = type_budget(tp, count_lines_chars(&full_lines));
        slice_lines_for_type(&full_lines, &mut budget)
    } else {
        full_lines
    };

    let mut children: Vec<Svgr<'a>> = Vec::new();
    if plate_alpha > 0.001 {
        let pill_w = if layer.has_explicit_w {
            bw.max(8.0)
        } else {
            (widest + pad_x * 2.0).clamp(64.0 * dp, wf * 0.90)
        };
        let pill_h = if layer.has_explicit_h {
            bh.max(8.0)
        } else {
            (text_h + pad_y * 2.0).max(font_size * 1.4)
        };
        let r = layer
            .radius
            .map(|v| v * dp)
            .unwrap_or(12.0 * dp)
            .min(pill_w * 0.5)
            .min(pill_h * 0.5);

        children.push(fframes::svgr!(
            <rect
                x={-pill_w * 0.5}
                y={-pill_h * 0.5}
                width={pill_w}
                height={pill_h}
                rx={r}
                ry={r}
                fill={bg.to_string()}
                fill-opacity={plate_alpha}
                stroke="#ffffff"
                stroke-opacity={0.10 * plate_alpha}
                stroke-width={(1.0 * dp).max(0.5)}
            />
        ));
    }

    let first_y = -text_h * 0.5 + lh * 0.5;
    children.extend(render_text_lines(
        &draw_lines,
        0.0,
        first_y,
        lh,
        "middle",
        &layer.font_svg,
        font_size,
        weight,
        fg,
        fg_a,
        plate_alpha < 0.25,
        dp,
    ));

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

/// Builds an even-odd SVG path consisting of a huge outer surround rectangle minus a
/// centered rounded-rectangle (or elliptical) hole of size `(hw, hh)` and corner radius `r`.
fn spotlight_evenodd_path(outer_half: f64, hw: f64, hh: f64, radius: f64) -> String {
    let m = outer_half;
    let mut d = format!("M {neg} {neg} L {m} {neg} L {m} {m} L {neg} {m} Z", neg = -m);
    if hw < 0.5 || hh < 0.5 {
        return d;
    }

    let x0 = -hw * 0.5;
    let x1 = hw * 0.5;
    let y0 = -hh * 0.5;
    let y1 = hh * 0.5;
    let rx = radius.clamp(0.0, hw * 0.5);
    let ry = radius.clamp(0.0, hh * 0.5);

    if rx < 0.05 && ry < 0.05 {
        d.push_str(&format!(" M {x0} {y0} L {x1} {y0} L {x1} {y1} L {x0} {y1} Z"));
        return d;
    }

    // Standard cubic Bezier quarter-circle constant (4/3 * (sqrt(2) - 1)).
    const K: f64 = 0.552_284_749_830_793_6;
    let kx = rx * K;
    let ky = ry * K;

    d.push_str(&format!(
        " M {} {} L {} {} C {} {} {} {} {} {} L {} {} C {} {} {} {} {} {} L {} {} C {} {} {} {} {} {} L {} {} C {} {} {} {} {} {} Z",
        x0 + rx, y0,
        x1 - rx, y0,
        x1 - rx + kx, y0, x1, y0 + ry - ky, x1, y0 + ry,
        x1, y1 - ry,
        x1, y1 - ry + ky, x1 - rx + kx, y1, x1 - rx, y1,
        x0 + rx, y1,
        x0 + rx - kx, y1, x0, y1 - ry + ky, x0, y1 - ry,
        x0, y0 + ry,
        x0, y0 + ry - ky, x0 + rx - kx, y0, x0 + rx, y0,
    ));
    d
}

#[allow(clippy::too_many_arguments)]
fn render_spotlight<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    wf: f64,
    hf: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
) -> Svgr<'a> {
    let (bg, bg_a) = color_or(&layer.background, "#000000");
    let surround_alpha = (layer.dim.unwrap_or(0.72) * bg_a * opacity).clamp(0.0, 1.0);

    // Apply scale to the hole dimensions while keeping the outer surround covering the entire canvas.
    let hole_w = (bw * scale).max(0.0);
    let hole_h = (bh * scale).max(0.0);
    let r = layer.radius.map(|v| v * dp).unwrap_or(16.0 * dp) * scale;
    let outer_half = (wf + hf) * 2.0 + cx.abs() + cy.abs();
    let path_d = spotlight_evenodd_path(outer_half, hole_w, hole_h, r);

    let mut children: Vec<Svgr<'a>> = Vec::new();
    if surround_alpha > 0.0005 {
        children.push(fframes::svgr!(
            <path
                d={path_d}
                fill={bg.to_string()}
                fill-opacity={surround_alpha}
                fill-rule="evenodd"
            />
        ));
    }

    // Optional highlight rim outside the hole when color, accent, or stroke is explicitly specified.
    let explicit_rim = layer.color.is_some()
        || layer.accent.is_some()
        || layer.stroke.is_some_and(|s| s > 0.0);
    if explicit_rim && hole_w >= 1.0 && hole_h >= 1.0 {
        let (rim_color, rim_a) = if layer.color.is_some() {
            color_or(&layer.color, DEFAULT_ACCENT)
        } else {
            color_or(&layer.accent, DEFAULT_ACCENT)
        };
        let sw = (layer.stroke.unwrap_or(2.5) * dp * scale).max(1.0);
        // Expand outward by sw/2 so the clear interior of the hole stays 100% unmodified.
        let rw = hole_w + sw;
        let rh = hole_h + sw;
        let rr = (r.min(hole_w * 0.5).min(hole_h * 0.5) + sw * 0.5)
            .min(rw * 0.5)
            .min(rh * 0.5);
        children.push(fframes::svgr!(
            <rect
                x={-rw * 0.5}
                y={-rh * 0.5}
                width={rw}
                height={rh}
                rx={rr}
                ry={rr}
                fill="none"
                stroke={rim_color.to_string()}
                stroke-opacity={(rim_a * opacity).clamp(0.0, 1.0)}
                stroke-width={sw}
            />
        ));
    }

    let ts = center_transform(cx, cy, rotate, 1.0);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_box<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
    fonts: &FontRegistry,
) -> Svgr<'a> {
    if bw < 0.5 || bh < 0.5 {
        return Svgr::empty();
    }
    let (stroke_color, stroke_a) = if layer.color.is_some() {
        color_or(&layer.color, DEFAULT_ACCENT)
    } else {
        color_or(&layer.accent, DEFAULT_ACCENT)
    };
    let sw = layer.stroke.map(|v| v * dp).unwrap_or(4.0 * dp);
    let r = layer
        .radius
        .map(|v| v * dp)
        .unwrap_or(10.0 * dp)
        .min(bw * 0.5)
        .min(bh * 0.5);

    let has_fill = layer.background.is_some() || layer.dim.is_some_and(|d| d > 0.001);
    let mut children: Vec<Svgr<'a>> = Vec::new();

    if has_fill {
        let (fill_color, fill_a) = color_or(&layer.background, stroke_color);
        let fill_op = (layer.dim.unwrap_or(0.16) * fill_a).clamp(0.0, 1.0);
        if fill_op > 0.001 {
            children.push(fframes::svgr!(
                <rect
                    x={-bw * 0.5}
                    y={-bh * 0.5}
                    width={bw}
                    height={bh}
                    rx={r}
                    ry={r}
                    fill={fill_color.to_string()}
                    fill-opacity={fill_op}
                />
            ));
        }
    }

    if sw > 0.05 {
        children.push(fframes::svgr!(
            <rect
                x={-bw * 0.5}
                y={-bh * 0.5}
                width={bw}
                height={bh}
                rx={r}
                ry={r}
                fill="none"
                stroke={stroke_color.to_string()}
                stroke-opacity={stroke_a}
                stroke-width={sw}
            />
        ));
    }

    // Optional corner tag label if `text` is supplied on a callout box.
    if let Some(label) = layer.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let font_size = layer.size.map(|s| s * dp).unwrap_or(22.0 * dp);
        let weight = layer.weight.unwrap_or(600);
        let pad_x = 12.0 * dp;
        let pad_y = 6.0 * dp;
        let max_lw = (bw - pad_x * 2.0).max(font_size * 2.0);
        let fitted = fonts.truncate_line_ellipsis(&layer.font_canonical, weight, font_size, label, max_lw);
        let lw = fonts.measure_text(&layer.font_canonical, weight, font_size, &fitted);
        let tag_w = (lw + pad_x * 2.0).min(bw.max(lw + pad_x * 2.0));
        let tag_h = font_size * 1.25 + pad_y * 2.0;
        let tag_r = (6.0 * dp).min(tag_h * 0.5);
        let tag_x = -bw * 0.5;
        let tag_y = -bh * 0.5 - tag_h - 6.0 * dp;
        children.push(fframes::svgr!(
            <rect
                x={tag_x}
                y={tag_y}
                width={tag_w}
                height={tag_h}
                rx={tag_r}
                ry={tag_r}
                fill={stroke_color.to_string()}
                fill-opacity={stroke_a}
            />
        ));
        children.push(fframes::svgr!(
            <text
                x={tag_x + pad_x}
                y={tag_y + tag_h * 0.5}
                fill="#0b0d12"
                font-family={layer.font_svg.clone()}
                font-size={font_size}
                font-weight={weight_svg_str(weight)}
                text-anchor="start"
                dominant-baseline="central"
            >
                {fitted}
            </text>
        ));
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_ring<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
) -> Svgr<'a> {
    let rx = bw * 0.5;
    let ry = bh * 0.5;
    if rx < 0.5 || ry < 0.5 {
        return Svgr::empty();
    }

    let (stroke_color, stroke_a) = if layer.color.is_some() {
        color_or(&layer.color, DEFAULT_ACCENT)
    } else {
        color_or(&layer.accent, DEFAULT_ACCENT)
    };
    let sw = layer.stroke.map(|v| v * dp).unwrap_or(4.5 * dp);
    let has_fill = layer.background.is_some() || layer.dim.is_some_and(|d| d > 0.001);

    let mut children: Vec<Svgr<'a>> = Vec::new();
    if has_fill {
        let (fill_color, fill_a) = color_or(&layer.background, stroke_color);
        let fill_op = (layer.dim.unwrap_or(0.14) * fill_a).clamp(0.0, 1.0);
        if fill_op > 0.001 {
            children.push(fframes::svgr!(
                <ellipse
                    cx="0"
                    cy="0"
                    rx={rx}
                    ry={ry}
                    fill={fill_color.to_string()}
                    fill-opacity={fill_op}
                />
            ));
        }
    }

    if sw > 0.05 {
        children.push(fframes::svgr!(
            <ellipse
                cx="0"
                cy="0"
                rx={rx}
                ry={ry}
                fill="none"
                stroke={stroke_color.to_string()}
                stroke-opacity={stroke_a}
                stroke-width={sw}
            />
        ));
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_arrow<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
) -> Svgr<'a> {
    if bw < 2.0 {
        return Svgr::empty();
    }

    let (fg, fg_a) = if layer.color.is_some() {
        color_or(&layer.color, DEFAULT_ACCENT)
    } else {
        color_or(&layer.accent, DEFAULT_ACCENT)
    };
    let sw = (layer.stroke.unwrap_or(6.0) * dp).max(1.5);
    let max_head_by_h = if bh >= 4.0 { bh * 0.9 } else { sw * 4.0 };
    let head_len = (sw * 4.4)
        .max(30.0 * dp)
        .min(bw * 0.45)
        .min(max_head_by_h.max(sw * 2.4));
    let head_half_w = (head_len * 0.64).min((bh * 0.5).max(sw * 1.6));

    // Horizontal pointing right: tail at -bw/2, sharp tip at +bw/2.
    let tail_x = -bw * 0.5;
    let tip_x = bw * 0.5;
    let base_x = tip_x - head_len;
    let notch_x = tip_x - head_len * 0.78;
    let shaft_start = (tail_x + sw * 0.5).min(notch_x);
    let shaft_end = (notch_x + sw * 0.25).min(tip_x - 1.0);

    let head_path = format!(
        "M {tip_x} 0 L {base_x} {} L {notch_x} 0 L {base_x} {} Z",
        -head_half_w, head_half_w
    );

    let mut children: Vec<Svgr<'a>> = Vec::new();
    if shaft_end > shaft_start + 0.2 {
        children.push(fframes::svgr!(
            <line
                x1={shaft_start}
                y1="0"
                x2={shaft_end}
                y2="0"
                stroke={fg.to_string()}
                stroke-opacity={fg_a}
                stroke-width={sw}
                stroke-linecap="round"
            />
        ));
    }
    children.push(fframes::svgr!(
        <path
            d={head_path}
            fill={fg.to_string()}
            fill-opacity={fg_a}
        />
    ));

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_matte<'a>(
    layer: &PreparedMotion,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
) -> Svgr<'a> {
    if bw < 0.5 || bh < 0.5 {
        return Svgr::empty();
    }
    let (fill_color, fill_a) = if layer.background.is_some() {
        color_or(&layer.background, "#000000")
    } else {
        color_or(&layer.color, "#000000")
    };
    let fill_op = (layer.dim.unwrap_or(1.0) * fill_a).clamp(0.0, 1.0);
    let r = layer
        .radius
        .map(|v| v * dp)
        .unwrap_or(0.0)
        .min(bw * 0.5)
        .min(bh * 0.5);

    let mut children: Vec<Svgr<'a>> = Vec::new();
    if fill_op > 0.0005 {
        children.push(fframes::svgr!(
            <rect
                x={-bw * 0.5}
                y={-bh * 0.5}
                width={bw}
                height={bh}
                rx={r}
                ry={r}
                fill={fill_color.to_string()}
                fill-opacity={fill_op}
            />
        ));
    }

    if let Some(stroke_dp) = layer.stroke.filter(|&s| s > 0.05) {
        let (sc, sa) = if layer.color.is_some() {
            color_or(&layer.color, DEFAULT_TEXT_COLOR)
        } else {
            color_or(&layer.accent, DEFAULT_TEXT_COLOR)
        };
        children.push(fframes::svgr!(
            <rect
                x={-bw * 0.5}
                y={-bh * 0.5}
                width={bw}
                height={bh}
                rx={r}
                ry={r}
                fill="none"
                stroke={sc.to_string()}
                stroke-opacity={sa}
                stroke-width={stroke_dp * dp}
            />
        ));
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

#[allow(clippy::too_many_arguments)]
fn render_progress<'a>(
    layer: &PreparedMotion,
    rel_frame: usize,
    cx: f64,
    cy: f64,
    bw: f64,
    bh: f64,
    dp: f64,
    rotate: f64,
    scale: f64,
    opacity: f64,
    type_progress: Option<f64>,
    fonts: &FontRegistry,
) -> Svgr<'a> {
    if bw < 2.0 {
        return Svgr::empty();
    }

    let frac = if layer.dur <= 1 {
        1.0
    } else {
        (rel_frame as f64 / (layer.dur - 1) as f64).clamp(0.0, 1.0)
    };

    let bar_w = bw.max(2.0);
    let bar_h = if layer.has_explicit_h {
        bh.max(2.0)
    } else {
        (14.0 * dp).min(bh.max(2.0))
    };
    let r = layer
        .radius
        .map(|v| v * dp)
        .unwrap_or(bar_h * 0.5)
        .min(bar_w * 0.5)
        .min(bar_h * 0.5);

    let (track_bg, track_a) = color_or(&layer.background, "#ffffff");
    let default_track_dim = if layer.background.is_some() { 0.85 } else { 0.24 };
    let track_op = (layer.dim.unwrap_or(default_track_dim) * track_a).clamp(0.0, 1.0);

    let (fill_color, fill_a) = if layer.accent.is_some() {
        color_or(&layer.accent, DEFAULT_ACCENT)
    } else {
        color_or(&layer.color, DEFAULT_ACCENT)
    };

    let fill_w = bar_w * frac;
    let clip_id = format!("splice-prog-{}", layer.index);
    let clip_ref = format!("url(#{clip_id})");

    let mut children: Vec<Svgr<'a>> = Vec::new();
    children.push(fframes::svgr!(
        <defs>
            <clipPath id={clip_id}>
                <rect
                    x={-bar_w * 0.5}
                    y={-bar_h * 0.5}
                    width={bar_w}
                    height={bar_h}
                    rx={r}
                    ry={r}
                />
            </clipPath>
        </defs>
    ));

    if track_op > 0.001 {
        children.push(fframes::svgr!(
            <rect
                x={-bar_w * 0.5}
                y={-bar_h * 0.5}
                width={bar_w}
                height={bar_h}
                rx={r}
                ry={r}
                fill={track_bg.to_string()}
                fill-opacity={track_op}
            />
        ));
    }

    if fill_w >= 0.5 {
        children.push(fframes::svgr!(
            <g clip-path={clip_ref}>
                <rect
                    x={-bar_w * 0.5}
                    y={-bar_h * 0.5}
                    width={fill_w}
                    height={bar_h}
                    fill={fill_color.to_string()}
                    fill-opacity={fill_a}
                />
            </g>
        ));
    }

    if let Some(label) = layer.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let (label_color, label_a) = color_or(&layer.color, DEFAULT_TEXT_COLOR);
        let font_size = layer.size.map(|s| s * dp).unwrap_or(24.0 * dp);
        let weight = layer.weight.unwrap_or(600);
        let fitted = fonts.truncate_line_ellipsis(&layer.font_canonical, weight, font_size, label, bar_w);
        let shown = if let Some(tp) = type_progress {
            let take = type_budget(tp, fitted.chars().count());
            fitted.chars().take(take).collect::<String>()
        } else {
            fitted
        };
        if !shown.is_empty() {
            let ly = -bar_h * 0.5 - font_size * 0.72 - 6.0 * dp;
            children.push(fframes::svgr!(
                <text
                    x={-bar_w * 0.5}
                    y={ly + 2.0 * dp}
                    fill="#000000"
                    fill-opacity={0.45 * label_a}
                    font-family={layer.font_svg.clone()}
                    font-size={font_size}
                    font-weight={weight_svg_str(weight)}
                    text-anchor="start"
                    dominant-baseline="central"
                >
                    {shown.clone()}
                </text>
            ));
            children.push(fframes::svgr!(
                <text
                    x={-bar_w * 0.5}
                    y={ly}
                    fill={label_color.to_string()}
                    fill-opacity={label_a}
                    font-family={layer.font_svg.clone()}
                    font-size={font_size}
                    font-weight={weight_svg_str(weight)}
                    text-anchor="start"
                    dominant-baseline="central"
                >
                    {shown}
                </text>
            ));
        }
    }

    let ts = center_transform(cx, cy, rotate, scale);
    fframes::svgr!(
        <g transform={SvgAttributeValue::Transform(ts)} opacity={opacity}>
            {children}
        </g>
    )
}

/// Validates and normalizes hex or simple CSS colors so malformed input never silently
/// drops a fill/stroke in usvgr. Splits 4- and 8-digit hex alpha into `SanitizedColor::alpha`.
fn sanitize_color(raw: Option<&str>) -> Option<SanitizedColor> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix('#') {
        if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        match hex.len() {
            3 => {
                let b = hex.as_bytes();
                let expanded = format!(
                    "#{}{}{}{}{}{}",
                    b[0] as char,
                    b[0] as char,
                    b[1] as char,
                    b[1] as char,
                    b[2] as char,
                    b[2] as char
                );
                return Some(SanitizedColor {
                    svg: expanded,
                    alpha: 1.0,
                });
            }
            4 => {
                let b = hex.as_bytes();
                let expanded = format!(
                    "#{}{}{}{}{}{}",
                    b[0] as char,
                    b[0] as char,
                    b[1] as char,
                    b[1] as char,
                    b[2] as char,
                    b[2] as char
                );
                let a = u8::from_str_radix(&format!("{}{}", b[3] as char, b[3] as char), 16).ok()?;
                return Some(SanitizedColor {
                    svg: expanded,
                    alpha: f64::from(a) / 255.0,
                });
            }
            6 => {
                return Some(SanitizedColor {
                    svg: format!("#{hex}"),
                    alpha: 1.0,
                });
            }
            8 => {
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                return Some(SanitizedColor {
                    svg: format!("#{}", &hex[0..6]),
                    alpha: f64::from(a) / 255.0,
                });
            }
            _ => return None,
        }
    }

    if s.eq_ignore_ascii_case("transparent") {
        return Some(SanitizedColor {
            svg: "#000000".to_string(),
            alpha: 0.0,
        });
    }

    if s.chars().all(|c| c.is_ascii_alphabetic()) {
        return Some(SanitizedColor {
            svg: s.to_ascii_lowercase(),
            alpha: 1.0,
        });
    }

    None
}