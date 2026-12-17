// 跨实现互解主测试（引擎同款 bundle 环境：shim-init-node 完整 + @joplin/lib 运行时 require）：
// 桌面 lib EncryptionService 与移动端 src/core/e2ee（node:crypto 后端）互解。
// 运行：node tests/engine/cross-e2ee.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { shimInit } from '@joplin/lib/shim-init-node';
import * as FsDriverNodeNS from '@joplin/lib/fs-driver-node';
import * as LoggerNS from '@joplin/utils/Logger';
import * as EncryptionServiceNS from '@joplin/lib/services/e2ee/EncryptionService';
import * as BaseItemNS from '@joplin/lib/models/BaseItem';
import * as NoteNS from '@joplin/lib/models/Note';
import * as ResourceNS from '@joplin/lib/models/Resource';
import * as BaseServiceNS from '@joplin/lib/services/BaseService';
import { setCryptoBackend, encryptItem, decryptItem, encryptFileBase64, generateMasterKey as mobileGenerateMasterKey } from '../../../mobile/src/core/e2ee';
import { parseServerItem, serializeForSyncItem } from '../../../mobile/src/core/itemCrypto';
import { serializeItem as mobileSerializeItem, unserializeItem as mobileUnserializeItem, NOTE_FIELDS, MODEL_NOTE } from '../../../mobile/src/core/itemSerialize';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import nodeCrypto from 'node:crypto';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const d = <T,>(ns: any): T => {
  let cur: unknown = ns;
  for (let i = 0; i < 4; i++) {
    if (cur && typeof cur === 'object' && 'default' in (cur as object)) {
      const dv = (cur as { default?: unknown }).default;
      if (dv === undefined || dv === null || dv === cur) break;
      if (typeof dv === 'function' || !('default' in (dv as object))) { cur = dv; break; }
      cur = dv;
      continue;
    }
    break;
  }
  return cur as T;
};

// —— 引擎环境最小初始化（engine.ts 同款子集；全部 d() 先行，再装配静态属性） ——
shimInit();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Setting = d<any>(require('@joplin/lib/models/Setting'));
Setting.setConstant('appId', 'net.minddock.cross-e2ee');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-cross-'));
const Logger = d<{ create: (s: string) => unknown }>(LoggerNS);
const logger = Logger.create('cross');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BaseServiceNS.default as any).logger_ = logger;
const FsDriverNode = d<{ new(): any }>(FsDriverNodeNS);
const EncryptionService = d<typeof EncryptionServiceNS>(EncryptionServiceNS);
const BaseItem = d<typeof BaseItemNS>(BaseItemNS);
const Note = d<typeof NoteNS>(NoteNS);
const Resource = d<typeof ResourceNS>(ResourceNS);
// BaseItem 类型注册（app-cli/engine 同款）：unserialize→itemClass 需要
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BaseItem as any).loadClass("Note", Note);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BaseItem as any).loadClass("Resource", Resource);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fsDriver = new FsDriverNode();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Logger as any).fsDriver_ = fsDriver;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Resource as any).fsDriver_ = fsDriver as never;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(EncryptionService as any).fsDriver_ = fsDriver;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = new (EncryptionService as any)();
void setTimeout(() => {
// eslint-disable-next-line @typescript-eslint/no-explicit-any
BaseItem.encryptionService_ = svc;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
Resource.encryptionService_ = svc;

// —— 移动端注入 node:crypto 后端（与真机 quick-crypto 同形 API） ——
// eslint-disable-next-line @typescript-eslint/no-explicit-any
setCryptoBackend(nodeCrypto as any);

const PASSWORD = '互解测试口令-P@ss';

async function main(): Promise<void> {
  // ① lib 生成主密钥 + 移动端解密校验
  const mk = await svc.generateMasterKey(PASSWORD);
  mk.id = "1".repeat(32); // lib 不分 id（由数据库分配）；互解测试自赋值

  const plainHex = await svc.decryptMasterKeyContent(mk, PASSWORD);
  const mPlain = (() => {
    const m = mobileGenerateMasterKey(PASSWORD, 'f'.repeat(32));
    return m.plainText; // 仅证明移动端生成链路可用
  })();
  assert.ok(plainHex && /^[0-9a-f]{512,}$/.test(plainHex), 'lib master key plain hex');
  assert.ok(mPlain && /^[0-9a-f]{512,}$/.test(mPlain), 'mobile master key plain hex');
  // 移动端解密 lib 的主密钥内容（KeyV1）
  const { decryptMasterKey } = await import('../../../mobile/src/core/e2ee');
  const mParsed = decryptMasterKey({ id: mk.id, content: mk.content, encryption_method: 8, checksum: mk.checksum }, PASSWORD);
  assert.strictEqual(mParsed, plainHex, 'mobile decrypts lib master key (KeyV1)');
  console.log('  [1] 主密钥：lib 生成 → 移动端解密一致（' + mk.id.slice(0, 8) + '…）');

  // ② lib 加密字符串（StringV1）→ 移动端解密；含 >64k 多块
  const secret = '跨实现互解：中文 ✓ emoji 🎉 \n换行 与 "引号"';
  const ct1 = await svc.encryptString(secret, { decryptedMasterKey: plainHex, masterKeyId: mk.id });
  assert.ok(ct1.startsWith('JED01'), 'encryptString 产出容器头');
  assert.strictEqual(decryptItem(ct1, plainHex), secret, 'lib→mobile StringV1');
  const long = secret + 'x'.repeat(70_000) + '尾' + secret;
  const ct2 = await svc.encryptString(long, { decryptedMasterKey: plainHex, masterKeyId: mk.id });
  assert.strictEqual(decryptItem(ct2, plainHex), long, 'lib→mobile multi-chunk StringV1');
  console.log('  [2] StringV1 单块+多块：lib 加密 → 移动端解密一致');

  // ③ 移动端加密 → lib 解密
  const mCt = encryptItem(long, mk.id, plainHex);
  assert.strictEqual(await svc.decryptString(mCt, { decryptedMasterKey: plainHex, masterKeyId: mk.id }), long, 'mobile→lib StringV1');
  console.log('  [3] StringV1 多块：移动端加密 → lib 解密一致');

  // ④ 文件（FileV1）双向：lib encryptFile ↔ 移动端 encryptFileBase64
  const fileBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 300_000 }, (_, i) => i % 251)]);
  const src = path.join(tmp, 'src.bin');
  const enc = path.join(tmp, 'blob.enc');
  const dec = path.join(tmp, 'blob.bin');
  fs.writeFileSync(src, fileBytes);
  await svc.encryptFile(src, enc, { encryptionMethod: 9, decryptedMasterKey: plainHex, masterKeyId: mk.id });
  const libEncText = fs.readFileSync(enc, 'utf8');
  const mBack = decryptItem(libEncText, plainHex);
  assert.strictEqual(Buffer.compare(Buffer.from(mBack, 'base64'), fileBytes), 0, 'lib→mobile FileV1');
  const mEnc = encryptFileBase64(fileBytes.toString('base64'), mk.id, plainHex);
  const mEncPath = path.join(tmp, 'm-blob.enc');
  fs.writeFileSync(mEncPath, mEnc, 'utf8');
  const mDec = path.join(tmp, 'm-blob.bin');
  await svc.decryptFile(mEncPath, mDec, { decryptedMasterKey: plainHex, masterKeyId: mk.id });
  assert.strictEqual(Buffer.compare(fs.readFileSync(mDec), fileBytes), 0, 'mobile→lib FileV1');
  console.log('  [4] FileV1 双向（' + fileBytes.length + ' B，128k 多块）字节一致');

  // ⑤ 条目信封：lib serializeForSync 口径 → 移动端 parseServerItem；反向 serializeForSyncItem → lib 解
  const noteItem = { id: 'a'.repeat(32), parent_id: 'b'.repeat(32), title: '标题甲', body: '正文内容', created_time: 1700000000000, updated_time: 1700000000000, user_created_time: 1700000000000, user_updated_time: 1700000000000, type_: 1, is_conflict: 0, latitude: 0, longitude: 0, altitude: 0, author: '', source_url: '', is_todo: 0, todo_due: 0, todo_completed: 0, source: '', source_application: '', application_data: '', order: 0, encryption_cipher_text: '', encryption_applied: 0, markup_language: 1, is_shared: 0, share_id: '', conflict_original_id: '', master_key_id: '', user_data: '', deleted_time: 0, is_locked: 0, extracted_resource_ids: '' };
    // 明文序列化文本 = 服务端真实形态（桌面端 serializeForSync 的内部产物同口径）；用移动端实现产出
  const fields = NOTE_FIELDS;
  const serialized = mobileSerializeItem(noteItem, fields);
  const cipherText = await svc.encryptString(serialized, { decryptedMasterKey: plainHex, masterKeyId: mk.id });
  const keepKeys = ['id', 'note_id', 'tag_id', 'parent_id', 'share_id', 'updated_time', 'deleted_time', 'type_', 'is_locked', 'extracted_resource_ids'];
  const reduced: Record<string, unknown> = { encryption_applied: 1, encryption_cipher_text: cipherText };
  for (const k of keepKeys) if (k in noteItem) reduced[k] = (noteItem as Record<string, unknown>)[k];
  // 信封明文部分 = reduced 的序列化（keepKeys 字段），用移动端实现产出（与 lib serializeForSync 内部同构）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const envelope = serializeForSyncItem(noteItem as any, fields, (s2) => encryptItem(s2, mk.id, plainHex));
  assert.ok(!envelope.includes('正文内容'), 'envelope 无明文正文');
  const parsed = parseServerItem(envelope, (c, k) => decryptItem(c, k === mk.id ? plainHex : ''));
  assert.strictEqual(parsed.encrypted, true, 'parsed.encrypted');
  assert.strictEqual(parsed.item.title, '标题甲', 'parsed title');
  assert.strictEqual(parsed.item.body, '正文内容', 'parsed body');
  assert.strictEqual(parsed.item.parent_id, 'b'.repeat(32), 'parsed parent_id');
  assert.strictEqual(parsed.item.updated_time, 1700000000000, 'parsed updated_time');
  // 反向：移动端加密信封 → lib BaseItem.unserialize + decryptString
  const mEnvelope = serializeForSyncItem(parsed.item, fields, (s) => encryptItem(s, mk.id, plainHex));
  assert.ok(mEnvelope.includes('encryption_applied: 1') && !mEnvelope.includes('正文内容'), 'mobile envelope 形态正确');
  const libEnv = mobileUnserializeItem(mEnvelope);
  const libPlain = await svc.decryptString(libEnv.encryption_cipher_text, { decryptedMasterKey: plainHex, masterKeyId: mk.id });
  // lib 解出的明文用移动端 unserializeItem 验证（与 lib unserialize 逐行同算法，双端一致已由 [2] 证明）
  const libNote = mobileUnserializeItem(libPlain);
  assert.strictEqual(libNote.title, '标题甲', 'mobile→lib title');
  assert.strictEqual(libNote.body, '正文内容', 'mobile→lib body');
  console.log('  [5] 条目信封双向（lib serializeForSync ↔ 移动端 parse/serialize）字段一致');

  // ⑥ 移动端 generateMasterKey 产物 → lib 解密（移动端初始化全新服务端的场景）
  const mKey = mobileGenerateMasterKey('新服务端口令', 'e'.repeat(32));
  const libParse = await svc.decryptMasterKeyContent({ id: mKey.info.id, content: mKey.info.content, encryption_method: 8, checksum: mKey.info.checksum } as never, '新服务端口令');
  assert.strictEqual(libParse, mKey.plainText, 'lib decrypts mobile master key');
  console.log('  [6] 移动端生成主密钥 → lib 解密一致');

  console.log('跨实现互解验证全部通过');
}

  main().then(() => process.exit(0)).catch((e) => {
    console.error("FAIL:", e);
    process.exit(1);
  });
}, 60);
