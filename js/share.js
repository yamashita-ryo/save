// ファイルの書き出し。共有シート（Web Share API）が使えればそれを使い、
// だめならダウンロードにフォールバックする。
//
// 注意: iOSのSafariでは、share()はユーザー操作の直後でないと呼べない。
// 呼ぶ前に時間のかかる処理（IndexedDBの読み出しなど）を挟まないこと。
// 呼び出し側で、書き出すバイト列をあらかじめ用意しておく。

export async function exportFile(bytes, filename, mime = 'application/octet-stream') {
  const file = new File([bytes], filename, { type: mime });

  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return 'shared';
    } catch (e) {
      if (e?.name === 'AbortError') return 'cancelled';
      // それ以外の失敗はダウンロードにフォールバック
    }
  }

  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return 'downloaded';
}

export function safeFilename(s) {
  return s.replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 80) || 'save';
}
