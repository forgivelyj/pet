//! Native Rust TTS synthesis adapters for AI Desktop Pet.
//!
//! 1. **Edge Neural TTS** (`synthesize_edge_tts`): Free, high-quality Microsoft
//!    neural voices (Xiaoyi, Xiaoxiao, Yunxi, etc.) over WebSocket with zero API key.
//! 2. **OpenAI-Compatible TTS** (`synthesize_openai_tts`): Standard `/audio/speech`
//!    POST endpoint supporting OpenAI, SiliconFlow, Fish Audio, CosyVoice, GPT-SoVITS, etc.
//!
//! Both return base64-encoded audio bytes + MIME type so the WebView plays them cleanly
//! via `HTMLAudioElement` with zero CORS restrictions.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
};
use uuid::Uuid;

const EDGE_TRUSTED_CLIENT_TOKEN: &str = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_CHROMIUM_FULL_VERSION: &str = "130.0.2849.68";
const EDGE_SEC_MS_GEC_VERSION: &str = "1-130.0.2849.68";
const WIN_EPOCH_OFFSET_SECS: u64 = 11_644_473_600;

#[derive(Clone, Debug, Serialize)]
pub struct TtsAudioResult {
    pub audio_base64: String,
    pub mime_type: String,
}

/// Escapes XML special characters for safe SSML embedding.
pub fn escape_ssml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Converts a multiplier rate (e.g. `1.15`, `0.85`) to Edge SSML percentage (`+15%`, `-15%`).
pub fn format_edge_rate(rate: f32) -> String {
    let clamped = rate.clamp(0.5, 2.0);
    let pct = ((clamped - 1.0) * 100.0).round() as i32;
    if pct >= 0 {
        format!("+{pct}%")
    } else {
        format!("{pct}%")
    }
}

/// Converts a multiplier pitch (e.g. `1.1`, `0.9`) to Edge SSML Hz offset (`+5Hz`, `-5Hz`).
pub fn format_edge_pitch(pitch: f32) -> String {
    let clamped = pitch.clamp(0.5, 2.0);
    let hz = ((clamped - 1.0) * 50.0).round() as i32;
    if hz >= 0 {
        format!("+{hz}Hz")
    } else {
        format!("{hz}Hz")
    }
}

/// Builds a valid Edge TTS SSML document.
pub fn build_edge_ssml(text: &str, voice: &str, rate: f32, pitch: f32) -> String {
    let safe_text = escape_ssml_text(text.trim());
    let safe_voice = if voice.trim().is_empty() {
        "zh-CN-XiaoyiNeural"
    } else {
        voice.trim()
    };
    let rate_str = format_edge_rate(rate);
    let pitch_str = format_edge_pitch(pitch);

    format!(
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>\
         <voice name='{safe_voice}'>\
         <prosody pitch='{pitch_str}' rate='{rate_str}' volume='+0%'>{safe_text}</prosody>\
         </voice></speak>"
    )
}

/// Generates Microsoft Edge TTS `Sec-MS-GEC` anti-abuse token from a Unix timestamp.
pub fn generate_sec_ms_gec(unix_secs: u64) -> String {
    let win_secs = unix_secs.saturating_add(WIN_EPOCH_OFFSET_SECS);
    // Round down to nearest 5-minute (300s) boundary, then convert to 100ns ticks
    let rounded_secs = win_secs - (win_secs % 300);
    let ticks = rounded_secs.saturating_mul(10_000_000);
    let payload = format!("{ticks}{EDGE_TRUSTED_CLIENT_TOKEN}");

    let mut hasher = Sha256::new();
    hasher.update(payload.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02X}"));
    }
    hex
}

/// Normalizes an OpenAI-compatible TTS endpoint URL without duplicating `/audio/speech`.
pub fn normalize_audio_speech_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/audio/speech") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/audio/speech")
    }
}

/// Synthesizes speech using Microsoft Edge Neural TTS (free, no API key required).
pub async fn synthesize_edge_tts(
    text: String,
    voice: String,
    rate: f32,
    pitch: f32,
) -> Result<TtsAudioResult, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("朗读文本不能为空".to_string());
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_else(|_| Duration::from_secs(0))
        .as_secs();
    let sec_ms_gec = generate_sec_ms_gec(now_secs);
    let conn_id = Uuid::new_v4().simple().to_string();

    let url = format!(
        "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1\
         ?TrustedClientToken={EDGE_TRUSTED_CLIENT_TOKEN}\
         &Sec-MS-GEC={sec_ms_gec}\
         &Sec-MS-GEC-Version={EDGE_SEC_MS_GEC_VERSION}\
         &ConnectionId={conn_id}"
    );

    let mut request = url
        .into_client_request()
        .map_err(|err| format!("构造 Edge TTS 请求失败: {err}"))?;
    let headers = request.headers_mut();
    headers.insert(
        "Origin",
        HeaderValue::from_static("chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"),
    );
    headers.insert(
        "User-Agent",
        HeaderValue::from_str(&format!(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/{EDGE_CHROMIUM_FULL_VERSION} Safari/537.36 \
             Edg/{EDGE_CHROMIUM_FULL_VERSION}"
        ))
        .map_err(|err| format!("设置 User-Agent 失败: {err}"))?,
    );

    let (mut ws_stream, _) =
        tokio::time::timeout(Duration::from_secs(12), connect_async(request))
            .await
            .map_err(|_| "连接 Edge 神经语音服务超时".to_string())?
            .map_err(|err| format!("连接 Edge 神经语音服务失败: {err}"))?;

    let config_msg = "Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n\
         {\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":\
         {\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"},\
         \"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}";

    ws_stream
        .send(Message::Text(config_msg.to_string()))
        .await
        .map_err(|err| format!("发送 Edge TTS 配置失败: {err}"))?;

    let req_id = Uuid::new_v4().simple().to_string();
    let ssml = build_edge_ssml(trimmed, &voice, rate, pitch);
    let ssml_msg = format!(
        "X-RequestId:{req_id}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n{ssml}"
    );

    ws_stream
        .send(Message::Text(ssml_msg))
        .await
        .map_err(|err| format!("发送 Edge TTS 文本失败: {err}"))?;

    let mut audio_bytes: Vec<u8> = Vec::new();

    let receive_result = tokio::time::timeout(Duration::from_secs(18), async {
        while let Some(msg_res) = ws_stream.next().await {
            match msg_res {
                Ok(Message::Binary(bin)) => {
                    if bin.len() >= 2 {
                        let header_len = u16::from_be_bytes([bin[0], bin[1]]) as usize;
                        let audio_start = 2 + header_len;
                        if audio_start < bin.len() {
                            let header_str =
                                String::from_utf8_lossy(&bin[2..audio_start.min(bin.len())]);
                            if header_str.contains("Path:audio") {
                                audio_bytes.extend_from_slice(&bin[audio_start..]);
                            }
                        }
                    }
                }
                Ok(Message::Text(txt)) => {
                    if txt.contains("Path:turn.end") {
                        break;
                    }
                }
                Ok(Message::Close(_)) => break,
                Err(err) => return Err(format!("接收 Edge 语音流失败: {err}")),
                _ => {}
            }
        }
        Ok(())
    })
    .await;

    let _ = ws_stream.close(None).await;

    match receive_result {
        Ok(Ok(())) => {}
        Ok(Err(err)) => return Err(err),
        Err(_) => return Err("Edge 神经语音合成超时".to_string()),
    }

    if audio_bytes.is_empty() {
        return Err("Edge 神经语音未返回音频数据".to_string());
    }

    Ok(TtsAudioResult {
        audio_base64: BASE64.encode(&audio_bytes),
        mime_type: "audio/mpeg".to_string(),
    })
}

/// Synthesizes speech using an OpenAI-compatible `/audio/speech` HTTP endpoint.
pub async fn synthesize_openai_tts(
    base_url: String,
    api_key: String,
    model: String,
    voice: String,
    text: String,
    speed: f32,
) -> Result<TtsAudioResult, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("朗读文本不能为空".to_string());
    }
    let endpoint = normalize_audio_speech_url(&base_url);
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
        return Err("TTS Base URL 必须以 http:// 或 https:// 开头".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|err| format!("创建 HTTP 客户端失败: {err}"))?;

    let payload = serde_json::json!({
        "model": if model.trim().is_empty() { "tts-1" } else { model.trim() },
        "input": trimmed,
        "voice": if voice.trim().is_empty() { "nova" } else { voice.trim() },
        "speed": speed.clamp(0.5, 2.0),
        "response_format": "mp3"
    });

    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .json(&payload);

    if !api_key.trim().is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key.trim()));
    }

    let response = req
        .send()
        .await
        .map_err(|err| format!("TTS 网络请求失败 ({endpoint}): {err}"))?;

    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("audio/mpeg")
        .split(';')
        .next()
        .unwrap_or("audio/mpeg")
        .trim()
        .to_string();

    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("读取 TTS 音频失败: {err}"))?;

    if !status.is_success() {
        let preview = String::from_utf8_lossy(&bytes);
        let short: String = preview.chars().take(180).collect();
        return Err(format!("TTS HTTP {} - {}", status.as_u16(), short));
    }

    if bytes.is_empty() {
        return Err("TTS 接口返回的音频为空".to_string());
    }

    Ok(TtsAudioResult {
        audio_base64: BASE64.encode(&bytes),
        mime_type: if content_type.starts_with("audio/") {
            content_type
        } else {
            "audio/mpeg".to_string()
        },
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_edge_ssml, escape_ssml_text, format_edge_pitch, format_edge_rate,
        generate_sec_ms_gec, normalize_audio_speech_url,
    };

    #[test]
    fn escape_ssml_handles_xml_entities() {
        assert_eq!(
            escape_ssml_text("A & B <tag> \"hi\" 'cat'"),
            "A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;cat&apos;"
        );
    }

    #[test]
    fn edge_rate_and_pitch_formatting_clamps_cleanly() {
        assert_eq!(format_edge_rate(1.0), "+0%");
        assert_eq!(format_edge_rate(1.2), "+20%");
        assert_eq!(format_edge_rate(0.85), "-15%");
        assert_eq!(format_edge_pitch(1.0), "+0Hz");
        assert_eq!(format_edge_pitch(1.2), "+10Hz");
        assert_eq!(format_edge_pitch(0.8), "-10Hz");
    }

    #[test]
    fn build_edge_ssml_wraps_voice_and_escaped_text() {
        let ssml = build_edge_ssml("你好 <猫>", "zh-CN-XiaoyiNeural", 1.1, 1.05);
        assert!(ssml.contains("name='zh-CN-XiaoyiNeural'"));
        assert!(ssml.contains("rate='+10%'"));
        assert!(ssml.contains("你好 &lt;猫&gt;"));
    }

    #[test]
    fn normalize_audio_speech_url_avoids_duplicate_suffix() {
        assert_eq!(
            normalize_audio_speech_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/audio/speech"
        );
        assert_eq!(
            normalize_audio_speech_url("https://api.openai.com/v1/audio/speech"),
            "https://api.openai.com/v1/audio/speech"
        );
    }

    #[test]
    fn sec_ms_gec_is_deterministic_64_char_upper_hex() {
        // Both timestamps fall inside the same 300s window (1_700_000_100 % 300 == 0)
        let a = generate_sec_ms_gec(1_700_000_110);
        let b = generate_sec_ms_gec(1_700_000_350);
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
        assert_eq!(a, b);
    }
}
