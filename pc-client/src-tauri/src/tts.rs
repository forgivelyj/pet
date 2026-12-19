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
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
};
use uuid::Uuid;

const EDGE_TRUSTED_CLIENT_TOKEN: &str = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_CHROMIUM_MAJOR_VERSION: &str = "143";
const EDGE_SEC_MS_GEC_VERSION: &str = "2-143.0.3650.75";
const WIN_EPOCH_OFFSET_SECS: u64 = 11_644_473_600;

const CS64_FACTOR: u32 = 0x8289_3933;
const CS64_ADJUSTMENT0: u32 = 0xF2F9_0B1A;
const CS64_ADJUSTMENT1: u32 = 0x0B1A_0000;
const CS64_COEFFICIENTS: [(u32, u32); 14] = [
    (0xE82E_91B1, 0xB327_00D0),
    (0x44DE_24C6, 0x88DF_F51D),
    (0x3BEB_65BC, 0x2951_4038),
    (0xC89C_5933, 0xB328_CBDF),
    (0x8D1E_C211, 0xD405_B4D5),
    (0x314E_F5D5, 0x26E5_5F3C),
    (0xE924_91B1, 0x6078_01C6),
    (0xF0A5_B9D5, 0x82B2_C1FB),
    (0x0606_4CF3, 0xFA51_A3DA),
    (0xDA79_FA60, 0x207C_C464),
    (0xBED2_0560, 0x3C3C_74F3),
    (0x89F9_C9F8, 0xD2D1_4B61),
    (0x35FA_38C6, 0xBB04_A2C1),
    (0xCB49_E3C6, 0xC562_6167),
];

const SHA256_INITIAL: [u32; 8] = [
    1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225,
];
const SHA256_STATE: [u32; 8] = [
    4255104674, 2435071207, 3192492180, 3442351626, 1811967817, 79508907, 4272990180, 66059218,
];
const SHA256_SCHEDULE: [u32; 14] = [
    3945054110, 358115615, 2696978146, 217723578, 2787307148, 3520959633, 3235718560, 4192668342,
    4039316851, 1884868174, 1904797190, 15051571, 3529027680, 1920361828,
];
const SHA256_ADJUSTMENT: u32 = 3386640039;
const SHA256_SIGMA0_ADJUSTMENT: u32 = 94112640;
const SHA256_SIGMA1_ADJUSTMENT: u32 = 758464;
const SHA256_ROUND_CONSTANTS: [u32; 64] = [
    1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993, 2453635748, 2870763221,
    3624381080, 310598401, 607225278, 1426881987, 1925078388, 2162078206, 2614888103, 3248222580,
    3835390401, 4022224774, 264347078, 604807628, 770255983, 1249150122, 1555081692, 1996064986,
    2554220882, 2821834349, 2952996808, 3210313671, 3336571891, 3584528711, 113926993, 338241895,
    666307205, 773529912, 1294757372, 1396182291, 1695183700, 1986661051, 2177026350, 2456956037,
    2730485921, 2820302411, 3259730800, 3345764771, 3516065817, 3600352804, 4094571909, 275423344,
    430227734, 506948616, 659060556, 883997877, 958139571, 1322822218, 1537002063, 1747873779,
    1955562222, 2024104815, 2227730452, 2361852424, 2428436474, 2756734187, 3204031479, 3329325298,
];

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

/// Strips Unicode emojis, pictographs, dingbats, variation selectors, ZWJ, and decorative symbols
/// so Edge / OpenAI TTS engines never read emoji names ("爪印", "闪光", "爱心") aloud.
pub fn strip_emojis_for_speech(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let cp = ch as u32;
        let is_emoji_or_symbol = matches!(
            cp,
            0x200D          // ZWJ
            | 0x20E3        // Combining Enclosing Keycap
            | 0xFE00..=0xFE0F // Variation Selectors
            | 0x2300..=0x23FF // Misc Technical (watches, hourglass, etc.)
            | 0x2600..=0x27BF // Misc Symbols & Dingbats (hearts, stars, sparkles, weather)
            | 0x2B00..=0x2BFF // Misc Symbols and Arrows
            | 0x1F000..=0x1FAFF // Supplementary Plane Emojis & Pictographs (🐾🐟✨😊 etc.)
        ) || matches!(ch, '♥' | '♡' | '❤' | '❥' | '✦' | '✧' | '★' | '☆' | '♪' | '♫' | '♬' | '*' | '_' | '`' | '#');
        if !is_emoji_or_symbol {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Builds a valid Edge TTS SSML document.
pub fn build_edge_ssml(text: &str, voice: &str, rate: f32, pitch: f32) -> String {
    let stripped = strip_emojis_for_speech(text);
    let safe_text = escape_ssml_text(stripped.trim());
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

#[inline]
fn rol16(value: u32) -> u32 {
    value.rotate_left(16)
}

#[inline]
fn sigma0(v: u32) -> u32 {
    v.rotate_right(7) ^ v.rotate_right(18) ^ (v >> 3)
}

#[inline]
fn sigma1(v: u32) -> u32 {
    v.rotate_right(17) ^ v.rotate_right(19) ^ (v >> 10)
}

fn expand_sha256_schedule(words: &mut Vec<u32>, first_word: usize) {
    for index in first_word..64 {
        let val = sigma1(words[index - 2])
            .wrapping_add(words[index - 7])
            .wrapping_add(sigma0(words[index - 15]))
            .wrapping_add(words[index - 16]);
        words.push(val);
    }
}

fn sha256_rounds(state: [u32; 8], words: &[u32], first_round: usize) -> [u32; 8] {
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
    for index in first_round..64 {
        let k = if first_round == 14 && index == 14 {
            SHA256_ADJUSTMENT
        } else {
            SHA256_ROUND_CONSTANTS[index]
        };
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = g ^ (e & (f ^ g));
        let t1 = h
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(k)
            .wrapping_add(words[index]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) | (c & (a | b));
        let t2 = s0.wrapping_add(maj);

        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
    }
    [a, b, c, d, e, f, g, h]
}

fn sha256_v2_init(prefix7: &[u8]) -> [u32; 8] {
    let mut words = Vec::with_capacity(64);
    words.resize(14, 0u32);
    words.push(u32::from_be_bytes([0, prefix7[0], prefix7[1], prefix7[2]]));
    words.push(u32::from_be_bytes([
        prefix7[3], prefix7[4], prefix7[5], prefix7[6],
    ]));

    for index in 16..30 {
        let mut value = SHA256_SCHEDULE[index - 16];
        if index - 2 >= 14 {
            let s1 = if index == 16 {
                sigma1(words[index - 2]) ^ SHA256_SIGMA1_ADJUSTMENT
            } else {
                sigma1(words[index - 2])
            };
            value = value.wrapping_add(s1);
        }
        if index - 7 >= 14 {
            value = value.wrapping_add(words[index - 7]);
        }
        if index - 15 >= 14 {
            let s0 = if index == 29 {
                sigma0(words[index - 15]) ^ SHA256_SIGMA0_ADJUSTMENT
            } else {
                sigma0(words[index - 15])
            };
            value = value.wrapping_add(s0);
        }
        words.push(value);
    }

    let w30 = sigma1(words[28])
        .wrapping_add(words[23])
        .wrapping_add(sigma0(words[15]))
        .wrapping_add(words[14])
        .wrapping_add(SHA256_ADJUSTMENT)
        .wrapping_sub(SHA256_ROUND_CONSTANTS[14]);
    words.push(w30);

    expand_sha256_schedule(&mut words, 31);
    let working = sha256_rounds(SHA256_STATE, &words, 14);
    let mut out = [0u32; 8];
    for i in 0..8 {
        out[i] = SHA256_INITIAL[i].wrapping_add(working[i]);
    }
    out
}

#[allow(clippy::chunks_exact_to_as_chunks)]
fn sha256_v2_digest(data: &[u8]) -> [u8; 32] {
    let total_len = 57 + data.len();
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(&data[7..]);
    padded.push(0x80);
    let pad_zeros = (55usize.wrapping_sub(total_len)) % 64;
    padded.resize(padded.len() + pad_zeros, 0);
    padded.extend_from_slice(&((total_len as u64) * 8).to_be_bytes());

    let mut state = sha256_v2_init(&data[..7]);
    for chunk in padded.chunks_exact(64) {
        let mut words = Vec::with_capacity(64);
        for w in chunk.chunks_exact(4) {
            words.push(u32::from_be_bytes([w[0], w[1], w[2], w[3]]));
        }
        expand_sha256_schedule(&mut words, 16);
        let working = sha256_rounds(state, &words, 0);
        for i in 0..8 {
            state[i] = state[i].wrapping_add(working[i]);
        }
    }

    let mut digest = [0u8; 32];
    for (i, word) in state.iter().enumerate() {
        digest[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

#[allow(clippy::chunks_exact_to_as_chunks)]
fn words_le4_even(data: &[u8]) -> Vec<u32> {
    let mut padded = data.to_vec();
    let rem = padded.len() % 4;
    if rem != 0 {
        padded.resize(padded.len() + (4 - rem), 0);
    }
    let mut words: Vec<u32> = padded
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    if words.len() % 2 == 1 {
        words.push(0);
    }
    words
}

fn cs64_digest(data: &[u8], sha256_digest: &[u8; 32]) -> (u32, u32) {
    let key_a = u32::from_le_bytes([
        sha256_digest[0],
        sha256_digest[1],
        sha256_digest[2],
        sha256_digest[3],
    ]) | 1;
    let key_b = u32::from_le_bytes([
        sha256_digest[4],
        sha256_digest[5],
        sha256_digest[6],
        sha256_digest[7],
    ]) | 1;
    let factors = [
        key_a.wrapping_mul(CS64_FACTOR),
        key_b.wrapping_mul(CS64_FACTOR),
    ];

    let mut terms: Vec<u32> = CS64_COEFFICIENTS
        .iter()
        .enumerate()
        .map(|(i, (coef, _))| coef.wrapping_mul(factors[i % 2]))
        .collect();
    let mut offsets: Vec<u32> = CS64_COEFFICIENTS.iter().map(|(_, off)| *off).collect();

    let mut prefixed = Vec::with_capacity(data.len() + 1);
    prefixed.push(0u8);
    prefixed.extend_from_slice(data);

    for (index, word) in words_le4_even(&prefixed).into_iter().enumerate() {
        let mut term = word.wrapping_mul(if index % 2 == 0 { key_a } else { key_b });
        let mut offset =
            rol16(word).wrapping_mul(if index % 2 == 0 { 0xEF05_69FB } else { 0xC317_13DB });
        if index == 0 {
            term = term.wrapping_add(CS64_ADJUSTMENT0.wrapping_mul(factors[0]));
            offset = offset.wrapping_add(CS64_ADJUSTMENT1);
        }
        terms.push(term);
        offsets.push(offset);
    }

    let mut swap_acc: u32 = 0;
    let mut swap_last: u32 = 0;
    let mut state: u32 = 0;
    let mut acc: u32 = 0;

    for idx in (0..terms.len()).step_by(2) {
        let x = terms[idx];
        let y = terms[idx + 1];

        let t = rol16(offsets[idx].wrapping_add(x));
        let q = t.wrapping_mul(0x76F5_0F34);
        swap_acc = swap_acc.wrapping_add(rol16(q).wrapping_mul(0xC3EF_EA97).wrapping_add(q));

        let t = rol16(offsets[idx + 1].wrapping_add(y));
        let q = t.wrapping_mul(0x1881_CE3C);
        swap_last = rol16(q).wrapping_mul(0x35BD_1EC9).wrapping_add(q);
        swap_acc = swap_acc.wrapping_add(swap_last);

        state = state.wrapping_mul(key_a).wrapping_add(x);
        state = rol16(state).wrapping_mul(0xCF98_B111);
        state = rol16(state).wrapping_mul(0x8708_5B9F);
        state = rol16(state).wrapping_mul(0x12CE_B96D);
        state = rol16(state).wrapping_mul(0x257E_1D83);
        acc = acc.wrapping_add(state);

        let t = state.wrapping_mul(key_b).wrapping_add(y);
        let t = rol16(t).wrapping_mul(0xA274_16F5);
        let t = rol16(t).wrapping_mul(0xD383_96FF);
        state = rol16(rol16(t).wrapping_mul(0x7C93_2B89)).wrapping_mul(0xBFA4_9F69);
        acc = acc.wrapping_add(state);
    }

    (swap_last ^ state, swap_acc ^ acc)
}

/// Generates Microsoft Edge TTS v2 `Sec-MS-GEC` anti-abuse token (`<16-hex>-<64-hex>`).
pub fn generate_sec_ms_gec(unix_secs: u64) -> String {
    let win_secs = unix_secs.saturating_add(WIN_EPOCH_OFFSET_SECS);
    // Round down to nearest 5-minute (300s) boundary, then convert to 100ns ticks
    let rounded_secs = win_secs - (win_secs % 300);
    let ticks = rounded_secs.saturating_mul(10_000_000);
    let payload = format!("{ticks}{EDGE_TRUSTED_CLIENT_TOKEN}");

    let digest = sha256_v2_digest(payload.as_bytes());
    let (w0, w1) = cs64_digest(payload.as_bytes(), &digest);
    let mut cs64_bytes = [0u8; 8];
    cs64_bytes[..4].copy_from_slice(&w0.to_le_bytes());
    cs64_bytes[4..].copy_from_slice(&w1.to_le_bytes());

    let mut out = String::with_capacity(81);
    for byte in cs64_bytes {
        out.push_str(&format!("{byte:02X}"));
    }
    out.push('-');
    for byte in digest {
        out.push_str(&format!("{byte:02X}"));
    }
    out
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

fn edge_timestamp_string() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_else(|_| Duration::from_secs(0))
        .as_secs();
    format!("{secs}Z")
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
    let muid = Uuid::new_v4().simple().to_string().to_uppercase();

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
    headers.insert("Pragma", HeaderValue::from_static("no-cache"));
    headers.insert("Cache-Control", HeaderValue::from_static("no-cache"));
    headers.insert(
        "Accept-Language",
        HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"),
    );
    headers.insert(
        "Cookie",
        HeaderValue::from_str(&format!("muid={muid};"))
            .map_err(|err| format!("设置 Cookie 失败: {err}"))?,
    );
    headers.insert(
        "User-Agent",
        HeaderValue::from_str(&format!(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/{EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 \
             Edg/{EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0"
        ))
        .map_err(|err| format!("设置 User-Agent 失败: {err}"))?,
    );

    let (mut ws_stream, _) =
        tokio::time::timeout(Duration::from_secs(12), connect_async(request))
            .await
            .map_err(|_| "连接 Edge 神经语音服务超时".to_string())?
            .map_err(|err| format!("连接 Edge 神经语音服务失败: {err}"))?;

    let ts = edge_timestamp_string();
    let config_msg = format!(
        "X-Timestamp:{ts}\r\n\
         Content-Type:application/json; charset=utf-8\r\n\
         Path:speech.config\r\n\r\n\
         {{\"context\":{{\"synthesis\":{{\"audio\":{{\"metadataoptions\":\
         {{\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"}},\
         \"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}}}}}"
    );

    ws_stream
        .send(Message::Text(config_msg))
        .await
        .map_err(|err| format!("发送 Edge TTS 配置失败: {err}"))?;

    let req_id = Uuid::new_v4().simple().to_string();
    let ssml = build_edge_ssml(trimmed, &voice, rate, pitch);
    let ssml_msg = format!(
        "X-RequestId:{req_id}\r\n\
         Content-Type:application/ssml+xml\r\n\
         X-Timestamp:{ts}\r\n\
         Path:ssml\r\n\r\n\
         {ssml}"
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
    let cleaned = strip_emojis_for_speech(&text);
    let trimmed = cleaned.trim();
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
        let ssml = build_edge_ssml("你好 <猫> 🐾✨😊♥", "zh-CN-XiaoyiNeural", 1.1, 1.05);
        assert!(ssml.contains("name='zh-CN-XiaoyiNeural'"));
        assert!(ssml.contains("rate='+10%'"));
        assert!(ssml.contains("你好 &lt;猫&gt;"));
        assert!(!ssml.contains('🐾'));
        assert!(!ssml.contains('✨'));
        assert!(!ssml.contains('😊'));
        assert!(!ssml.contains('♥'));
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
    fn sec_ms_gec_is_deterministic_v2_token() {
        // Both timestamps fall inside the same 300s window (1_700_000_100 % 300 == 0)
        let a = generate_sec_ms_gec(1_700_000_110);
        let b = generate_sec_ms_gec(1_700_000_350);
        assert_eq!(
            a,
            "0919602B5750900A-EC9DD394F23CB5635CF62A0E8E24136DCD32B26D10C543B10082E482D7516397"
        );
        assert_eq!(a, b);
    }

    #[test]
    #[ignore]
    fn live_edge_tts_synthesis_varies_by_voice_and_prosody() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        rt.block_on(async {
            let res_xiaoyi = super::synthesize_edge_tts(
                "喵呜，铲屎官好呀！".to_string(),
                "zh-CN-XiaoyiNeural".to_string(),
                1.0,
                1.0,
            )
            .await
            .expect("XiaoyiNeural synthesis failed");
            let res_yunxi = super::synthesize_edge_tts(
                "喵呜，铲屎官好呀！".to_string(),
                "zh-CN-YunxiNeural".to_string(),
                1.2,
                1.15,
            )
            .await
            .expect("YunxiNeural synthesis failed");

            println!(
                "XiaoyiNeural base64 len = {}, YunxiNeural base64 len = {}",
                res_xiaoyi.audio_base64.len(),
                res_yunxi.audio_base64.len()
            );
            assert!(res_xiaoyi.audio_base64.len() > 2000);
            assert!(res_yunxi.audio_base64.len() > 2000);
            assert_ne!(res_xiaoyi.audio_base64, res_yunxi.audio_base64);
        });
    }
}
