<?php
/**
 * مشغّل نظيف — نسخة PHP (تعمل على أي استضافة مشتركة)
 * ارفع هذا الملف على استضافتك وافتحه بالمتصفح.
 * لا يحتاج أي مكتبات — فقط PHP 7.4+
 */
declare(strict_types=1);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const EDGES = [
    'https://65ddcb63cafd3.livekooravip.com',
    'https://igvx9jruqu7rsmmd5.livekooravip.com',
    'https://swu88gishgc7vpjd4.livekooravip.com',
];

function proxyUrl(string $url): ?string
{
    $env = stripos($url, 'https://') === 0 ? getenv('HTTPS_PROXY') : getenv('HTTP_PROXY');
    if (!$env) $env = getenv('HTTPS_PROXY') ?: getenv('HTTP_PROXY');
    return $env ?: null;
}

function httpGet(string $url, array $headers, int $timeout = 15): array
{
    $proxy = proxyUrl($url);

    // cURL أولاً (أسرع وأدق)
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        $opts = [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_TIMEOUT        => $timeout,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_SSL_VERIFYPEER => true,
        ];
        if ($proxy) {
            $opts[CURLOPT_PROXY] = $proxy;
            $opts[CURLOPT_HTTPPROXYTUNNEL] = true;
        }
        curl_setopt_array($ch, $opts);
        $body = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return ['status' => $code, 'body' => $body === false ? '' : $body];
    }

    // بديل: file_get_contents (إذا كانت cURL غير مفعّلة)
    $http = [
        'method'          => 'GET',
        'header'          => implode("\r\n", $headers),
        'timeout'         => $timeout,
        'ignore_errors'   => true,
        'follow_location' => 1,
    ];
    if ($proxy) {
        $http['proxy'] = $proxy;
        $http['request_fulluri'] = true;
    }
    $ctx = stream_context_create([
        'http' => $http,
        'ssl'  => ['verify_peer' => true, 'verify_peer_name' => true],
    ]);
    $body = @file_get_contents($url, false, $ctx);
    $code = 0;
    if (isset($http_response_header[0]) && preg_match('/\s(\d{3})\s/', $http_response_header[0], $m)) {
        $code = (int) $m[1];
    }
    return ['status' => $code, 'body' => $body === false ? '' : $body];
}

function resolvePath(string $playerUrl): ?string
{
    $r = httpGet($playerUrl, ['User-Agent: ' . UA, 'Accept: text/html']);
    if ($r['status'] !== 200) return null;
    if (!preg_match('/data-path="([^"]+)"/', $r['body'], $m)
        && !preg_match('/data-mobile-path="([^"]+)"/', $r['body'], $m)) {
        return null;
    }
    $parts = array_values(array_filter(explode('/', $m[1])));
    return 'kooora/' . end($parts);
}

function mintAndFetch(string $playerUrl, string $streamPath, string $variant): array
{
    foreach (EDGES as $edge) {
        $kt = httpGet($edge . '/kt', [
            'User-Agent: ' . UA,
            'Referer: ' . $playerUrl,
            'Accept: application/json',
        ]);
        if ($kt['status'] !== 200) continue;

        $j = json_decode($kt['body'], true);
        if (!$j || empty($j['sid']) || empty($j['key'])) continue;

        $token = md5($streamPath . $variant . $j['sid'] . $j['key']);
        $nonce = substr(bin2hex(random_bytes(6)), 0, 8);
        $url = $edge . '/' . $streamPath . $variant
             . '?ts=' . $j['now'] . '&nonce=' . $nonce
             . '&token=' . $token . '&sid=' . $j['sid'];

        $r = httpGet($url, ['User-Agent: ' . UA, 'Referer: ' . $playerUrl]);
        if ($r['status'] === 200 && strpos($r['body'], '#EXTM3U') === 0) {
            return ['ok' => true, 'body' => $r['body'], 'variant' => $variant];
        }
    }
    return ['ok' => false];
}

$isManifest = isset($_GET['m3u8']);
$playerUrl  = $_GET['u'] ?? 'https://912acsss8af382.siiir.online/playerv5.php?match=4876160&key=298a5fb08863d3e7ec37e2ded1df0ee3';
$variant    = $_GET['v'] ?? '_hlv_hd';

if ($isManifest) {
    header('Content-Type: application/vnd.apple.mpegurl; charset=utf-8');
    header('Access-Control-Allow-Origin: *');
    header('Cache-Control: no-store');

    $streamPath = resolvePath($playerUrl);
    if (!$streamPath) {
        http_response_code(502);
        echo '# cannot resolve stream path';
        exit;
    }

    $candidates = $variant ? [$variant] : ['_hlv_hd', '_hlv_sd', '_hlv_360p', '_hlv_240p', '_hlv'];
    foreach ($candidates as $v) {
        $out = mintAndFetch($playerUrl, $streamPath, $v);
        if ($out['ok']) {
            $body = $out['body'];
            if (strpos($body, '#EXT-X-STREAM-INF') !== false) {
                $lines = explode("\n", $body);
                foreach ($lines as $i => $line) {
                    if ($line === '' || $line[0] === '#') continue;
                    if (preg_match('/([A-Za-z0-9]+_(?:kc|sc|loco|mux|nmx|bg|adx|ttd|tvv|hlv)_(?:hd|sd|uhd|md|360p|240p))/', $line, $vm)) {
                        $lines[$i] = '?m3u8=1&v=_' . $vm[1] . '&u=' . urlencode($playerUrl);
                    }
                }
                $body = implode("\n", $lines);
            }
            echo $body;
            exit;
        }
    }
    http_response_code(502);
    echo '# stream unavailable';
    exit;
}

header('Content-Type: text/html; charset=utf-8');
$seed = htmlspecialchars($playerUrl, ENT_QUOTES);
?>
<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>مشغّل نظيف — بدون إعلانات</title>
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;700;800&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#07090f;color:#eef2ff;font-family:'Tajawal',system-ui,sans-serif;min-height:100dvh;
  background-image:radial-gradient(900px 500px at 80% -10%,rgba(34,211,238,.10),transparent 60%)}
.wrap{max-width:1100px;margin:0 auto;padding:14px;display:flex;flex-direction:column;gap:14px}
h1{font-size:16px;font-weight:800;display:flex;align-items:center;gap:10px}
h1 span{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;
  background:linear-gradient(145deg,rgba(34,211,238,.22),rgba(74,222,128,.14));border:1px solid rgba(34,211,238,.3);font-size:16px}
.stage{position:relative;aspect-ratio:16/9;background:#000;border-radius:16px;overflow:hidden;border:1px solid rgba(255,255,255,.09)}
video{width:100%;height:100%;display:block;object-fit:contain;background:#000}
.bar{display:flex;gap:8px;background:rgba(18,22,34,.82);border:1px solid rgba(255,255,255,.09);border-radius:14px;padding:8px}
.bar input{flex:1;min-width:0;background:transparent;border:none;outline:none;color:#eef2ff;font-family:inherit;font-size:13px;padding:8px;direction:ltr}
button{border:none;cursor:pointer;font-family:inherit;font-weight:700;font-size:13px;padding:10px 18px;border-radius:10px;
  background:linear-gradient(145deg,#22d3ee,#0891b2);color:#04121a}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{font-size:12px;color:#8b95ad;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.09);padding:7px 12px;border-radius:99px}
.chip b{color:#4ade80}
</style>
</head>
<body>
<div class="wrap">
  <h1><span>▶</span> مشغّل نظيف — بث مباشر بدون إعلانات</h1>
  <div class="stage"><video id="vid" controls playsinline webkit-playsinline autoplay muted></video></div>
  <div class="bar">
    <input id="u" value="<?= $seed ?>" dir="ltr">
    <button onclick="load(document.getElementById('u').value)">تشغيل</button>
  </div>
  <div class="chips">
    <div class="chip"><b>0</b> إعلانات</div>
    <div class="chip">بث مباشر</div>
  </div>
</div>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
<script>
let hls = null;
function load(raw) {
  if (!raw) return;
  if (hls) { hls.destroy(); hls = null; }
  const v = document.getElementById('vid');
  const src = '?m3u8=1&v=_hlv_hd&u=' + encodeURIComponent(raw);
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ lowLatencyMode: false, liveSyncDurationCount: 3, enableWorker: true, backBufferLength: 30 });
    hls.loadSource(src);
    hls.attachMedia(v);
    hls.on(Hls.Events.MANIFEST_PARSED, () => v.play().catch(() => {}));
    hls.on(Hls.Events.ERROR, (e, d) => {
      if (d && d.fatal) {
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      }
    });
  } else {
    v.src = src;
    v.play().catch(() => {});
  }
}
load(document.getElementById('u').value);
</script>
</body>
</html>
