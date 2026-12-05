// .sav ファイルの解析と生成。
// 形式: [SRAM本体] + [RTC 44または48バイト（RTC付きカートリッジのみ）]

import { RTC_44, RTC_48, newRtc, parseRtc, serializeRtc } from './rtc.js';

// .savを解析して { sram, rtc, rtcSynthesized } を返す。不正な場合は理由付きでthrowする。
// rtcSynthesized: RTCが.savに含まれず、新規に作った（時計がリセットされた状態になる）ことを示す。
export function parseSav(bytes, header, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header.hasBattery || !header.ramSize) {
    throw new Error('このゲームにはセーブ用のバッテリーRAMがありません');
  }
  const ram = header.ramSize;
  const len = bytes.length;

  if (header.hasTimer) {
    if (len === ram) {
      return { sram: bytes.slice(0, ram), rtc: newRtc(nowSec), rtcSynthesized: true };
    }
    if (len === ram + RTC_44 || len === ram + RTC_48) {
      return {
        sram: bytes.slice(0, ram),
        rtc: parseRtc(bytes.subarray(ram)),
        rtcSynthesized: false,
      };
    }
    throw new Error(
      `ファイルサイズが合いません（${len}バイト）。期待: ${ram}／${ram + RTC_44}／${ram + RTC_48}バイト`,
    );
  }

  if (len !== ram) {
    throw new Error(`ファイルサイズが合いません（${len}バイト）。期待: ${ram}バイト`);
  }
  return { sram: bytes.slice(0, ram), rtc: null, rtcSynthesized: false };
}

// 保存データから.savを組み立てる。RTCがあれば48バイト形式で末尾に付ける。
export function buildSav(sram, rtc) {
  if (!rtc) return sram.slice();
  const tail = serializeRtc(rtc);
  const out = new Uint8Array(sram.length + tail.length);
  out.set(sram, 0);
  out.set(tail, sram.length);
  return out;
}
