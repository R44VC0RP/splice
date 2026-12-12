mod export;
mod fonts;
mod media_store;
mod motion;
mod scene;
mod types;
mod video_decoder;

use crate::export::ExportManager;
use crate::fonts::FontRegistry;
use crate::media_store::MediaStore;
use crate::scene::{LoadedProject, PreviewGpuWorker, build_preview_tree, encode_jpeg};
use crate::types::{ExportRequest, ExportStatus, LoadRequest, LoadResponse};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use clap::Parser;
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

/// Maximum concurrent in-flight `/frame` renders (bounds peak RGBA/tree memory under
/// heavy parallel bursts while saturating decode + Metal GPU + JPEG encode).
const MAX_CONCURRENT_FRAMES: usize = 12;

#[derive(Debug, Parser)]
#[command(name = "splice-engine", about = "Runtime fframes/Metal render server for Splice")]
struct Args {
    /// Localhost TCP port to bind (always 127.0.0.1).
    #[arg(long, short = 'p', default_value_t = 4741)]
    port: u16,
}

struct AppState {
    loaded: RwLock<Option<Arc<LoadedProject>>>,
    media: Arc<MediaStore>,
    fonts: Arc<FontRegistry>,
    preview_gpu: PreviewGpuWorker,
    frame_permits: Arc<Semaphore>,
    export: Arc<ExportManager>,
}

fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

async fn health() -> impl IntoResponse {
    Json(json!({ "ok": true }))
}

async fn load_project(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LoadRequest>,
) -> Response {
    let media = Arc::clone(&state.media);
    let fonts = Arc::clone(&state.fonts);
    let result = tokio::task::spawn_blocking(move || {
        let files = media.resolve_project_files(&req.dir, &req.project);
        LoadedProject::build(req.dir, &req.project, &files, &fonts)
    })
    .await;

    match result {
        Ok(Ok(prepared)) => {
            let frames = prepared.duration_frames;
            *state.loaded.write() = Some(Arc::new(prepared));
            Json(LoadResponse { frames }).into_response()
        }
        Ok(Err(err)) => json_error(StatusCode::BAD_REQUEST, err),
        Err(join_err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("load worker failed: {join_err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct FrameQuery {
    scale: Option<f64>,
    quality: Option<u8>,
}

async fn get_frame(
    State(state): State<Arc<AppState>>,
    AxumPath(n): AxumPath<usize>,
    Query(query): Query<FrameQuery>,
) -> Response {
    let Some(loaded) = state.loaded.read().clone() else {
        return json_error(StatusCode::BAD_REQUEST, "no project loaded");
    };

    let scale = query.scale.unwrap_or(1.0);
    if !scale.is_finite() || scale <= 0.0 || scale > 8.0 {
        return json_error(StatusCode::BAD_REQUEST, format!("invalid scale: {scale}"));
    }
    let quality = query.quality.unwrap_or(80).clamp(1, 100);

    let out_w = ((loaded.width as f64 * scale).round() as usize).clamp(1, u16::MAX as usize);
    let out_h = ((loaded.height as f64 * scale).round() as usize).clamp(1, u16::MAX as usize);

    let Ok(_permit) = state.frame_permits.acquire().await else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "engine shutting down");
    };

    let media = Arc::clone(&state.media);
    let fonts = Arc::clone(&state.fonts);
    let tree_res = tokio::task::spawn_blocking(move || {
        build_preview_tree(loaded, media, fonts, n, out_w, out_h)
    })
    .await;

    let tree = match tree_res {
        Ok(Ok(tree)) => tree,
        Ok(Err(err)) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, err),
        Err(join_err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("frame prep worker failed: {join_err}"),
            );
        }
    };

    let rgba = match state
        .preview_gpu
        .rasterize(tree, out_w as u32, out_h as u32)
        .await
    {
        Ok(frame) => frame,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, err),
    };

    let jpeg_res = tokio::task::spawn_blocking(move || encode_jpeg(&rgba, quality)).await;
    match jpeg_res {
        Ok(Ok(bytes)) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "image/jpeg")],
            bytes,
        )
            .into_response(),
        Ok(Err(err)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, err),
        Err(join_err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("jpeg encode worker failed: {join_err}"),
        ),
    }
}

async fn start_export(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ExportRequest>,
) -> Response {
    let Some(loaded) = state.loaded.read().clone() else {
        return json_error(StatusCode::BAD_REQUEST, "no project loaded");
    };

    match state.export.start(
        loaded,
        Arc::clone(&state.media),
        Arc::clone(&state.fonts),
        req.out,
        req.from,
        req.to,
    ) {
        Ok(status) => Json(status).into_response(),
        Err((code, msg)) => json_error(code, msg),
    }
}

async fn export_status(State(state): State<Arc<AppState>>) -> Json<ExportStatus> {
    Json(state.export.status())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();

    let preview_gpu = PreviewGpuWorker::spawn()?;
    let media = Arc::new(MediaStore::new());
    let fonts = Arc::new(FontRegistry::load_system());

    // Periodically release idle video decoders and their buffered frames.
    let reaper_media = Arc::clone(&media);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let m = Arc::clone(&reaper_media);
            let _ = tokio::task::spawn_blocking(move || {
                m.reap_idle_decoders(Duration::from_secs(3));
            })
            .await;
        }
    });

    let state = Arc::new(AppState {
        loaded: RwLock::new(None),
        media,
        fonts,
        preview_gpu,
        frame_permits: Arc::new(Semaphore::new(MAX_CONCURRENT_FRAMES)),
        export: Arc::new(ExportManager::new()),
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/load", post(load_project))
        .route("/frame/{n}", get(get_frame))
        .route("/export", post(start_export).get(export_status))
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(state);

    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), args.port);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    eprintln!("splice-engine listening on http://{local_addr}");

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;

    Ok(())
}