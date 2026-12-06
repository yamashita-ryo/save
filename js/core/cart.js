// カートリッジ（ヘッダ解析とMBC）。
// 出典: Pan Docs "The Cartridge Header" / "MBCs"。
// M1時点で実装済み: ROMのみ, MBC1。MBC3(+RTC)/MBC5はM2で追加する。

export function parseHeader(rom) {
  const type = rom[0x147];
  const romSizes = { 0: 32768, 1: 65536, 2: 131072, 3: 262144, 4: 524288, 5: 1048576, 6: 2097152, 7: 4194304, 8: 8388608 };
  const ramSizes = [0, 2048, 8192, 32768, 131072, 65536];
  return {
    type,
    cgbFlag: rom[0x143],
    romBytes: romSizes[rom[0x148]] ?? rom.length,
    ramBytes: type === 0x05 || type === 0x06 ? 512 : (ramSizes[rom[0x149]] ?? 0), // MBC2は内蔵512x4bit
  };
}

// ROM/RAMのバンク制御。read/write は 0x0000-0x7FFF / 0xA000-0xBFFF のアクセス。
export class Cart {
  constructor(rom, sram) {
    this.rom = rom;
    this.header = parseHeader(rom);
    const t = this.header.type;
    this.mbc = t === 0 ? 0 : (t >= 1 && t <= 3) ? 1 : (t >= 0x0f && t <= 0x13) ? 3 : (t >= 0x19 && t <= 0x1e) ? 5 : -1;
    if (this.mbc < 0) throw new Error(`未対応のカートリッジタイプ: 0x${t.toString(16)}`);
    this.hasRam = this.header.ramBytes > 0;
    this.ram = new Uint8Array(this.header.ramBytes);
    if (sram) this.ram.set(sram.subarray(0, this.ram.length));
    this.romBankCount = Math.max(2, this.header.romBytes >> 14);
    this.ramBankCount = Math.max(1, this.ram.length >> 13);
    this.romBank = 1;
    this.ramBank = 0;
    this.ramEnable = false;
    this.mode = 0; // MBC1のバンクモード
    this.ramDirty = false;
  }

  read(a) {
    if (a < 0x4000) {
      if (this.mbc === 1 && this.mode === 1) {
        // MBC1のモード1: 上位2bitが0x0000-0x3FFFにも効く（大容量ROM用）
        return this.rom[(((this.ramBank << 5) % this.romBankCount) << 14) | a] ?? 0xff;
      }
      return this.rom[a];
    }
    return this.rom[((this.currentRomBank() % this.romBankCount) << 14) | (a & 0x3fff)] ?? 0xff;
  }

  currentRomBank() {
    if (this.mbc === 1) {
      return (this.romBank & 0x1f) | (this.ramBank << 5); // ramBankフィールドをMBC1の上位2bitとして共用
    }
    return this.romBank;
  }

  readRam(a) {
    if (!this.ramEnable || !this.hasRam) return 0xff;
    let bank = 0;
    if (this.mbc === 1) bank = this.mode === 1 ? this.ramBank : 0;
    else bank = this.ramBank;
    return this.ram[((bank % this.ramBankCount) << 13) | (a & 0x1fff)] ?? 0xff;
  }

  writeRam(a, v) {
    if (!this.ramEnable || !this.hasRam) return;
    let bank = 0;
    if (this.mbc === 1) bank = this.mode === 1 ? this.ramBank : 0;
    else bank = this.ramBank;
    const i = ((bank % this.ramBankCount) << 13) | (a & 0x1fff);
    if (i < this.ram.length && this.ram[i] !== v) { this.ram[i] = v; this.ramDirty = true; }
  }

  write(a, v) {
    if (this.mbc === 1) {
      switch (a >> 13) {
        case 0: this.ramEnable = (v & 0x0f) === 0x0a; break;
        case 1: this.romBank = (v & 0x1f) || 1; break; // 0は1として扱う
        case 2: this.ramBank = v & 3; break;
        default: this.mode = v & 1; break;
      }
    }
  }
}
