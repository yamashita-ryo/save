// カメラ映像からQRコードを読む。
// BarcodeDetector（Android Chromeなど）があればそれを使い、無い端末（iPhoneのSafariなど）は
// 同梱の jsQR（js/vendor/、Apache-2.0）で読む。jsQR は必要になったときだけ読み込む。

const MAX_SIDE = 960; // jsQR に渡す画像の長辺の上限（大きいと1フレームの解析が遅くなる）

let loading = null;
function loadJsQr() {
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('./vendor/jsQR.js', import.meta.url).href;
    s.onload = () => resolve(window.jsQR);
    s.onerror = () => { loading = null; s.remove(); reject(new Error('読み取り用のプログラムを読み込めませんでした')); };
    document.head.append(s);
  });
  return loading;
}

// 戻り値: video を受け取り、読み取った文字列の配列を返す関数
export async function makeQrReader() {
  if ('BarcodeDetector' in window) {
    const det = new window.BarcodeDetector({ formats: ['qr_code'] });
    return async (video) => (await det.detect(video)).map((f) => f.rawValue);
  }
  const jsQR = await loadJsQr();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return async (video) => {
    const { videoWidth: w, videoHeight: h } = video;
    if (!w || !h) return [];
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    return hit ? [hit.data] : [];
  };
}
