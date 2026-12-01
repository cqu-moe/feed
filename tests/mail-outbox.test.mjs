import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mailOutbox,mailProviderKey} from '../worker/mail-outbox.mjs';

const sha256=value=>createHash('sha256').update(value).digest('hex');

// Frozen against the pre-refactor producers: outboxId = sha('mail:<id>:<attempt>')[:24],
// dedupe = 'send-mail:<id>:<attempt>', and a v1 JSON with property order v,type,outboxId,messageId.
const legacy=[
  {messageId:'0123456789abcdef01234567',attempt:0,outboxId:'fa81661d27be5e6a23ef79fb',
    json:'{"v":1,"type":"send-mail","outboxId":"fa81661d27be5e6a23ef79fb","messageId":"0123456789abcdef01234567"}',
    jsonSha256:'1f05d05d11c83a8a51c6c7184908186c27b5ec2808c816cefc82db68fbded3b8'},
  {messageId:'89abcdef0123456789abcdef',attempt:0,outboxId:'41804762cea6402f66ddf4b6',
    json:'{"v":1,"type":"send-mail","outboxId":"41804762cea6402f66ddf4b6","messageId":"89abcdef0123456789abcdef"}',
    jsonSha256:'41967e6b358663a63df8cf6b29a3395ebe888cc3de67d2b39442b38f194ab966'},
  {messageId:'fedcba9876543210fedcba98',attempt:3,outboxId:'a958de4c3dc73257fce2d568',
    json:'{"v":1,"type":"send-mail","outboxId":"a958de4c3dc73257fce2d568","messageId":"fedcba9876543210fedcba98"}',
    jsonSha256:'aeccaada8f56ef14e368e949aa43913fde831b812a458bdbe05e1cd811a87132'},
];

test('mailOutbox reproduces the legacy id, dedupe key and exact v1 JSON bytes',async()=>{
  for(const item of legacy){
    const outbox=await mailOutbox(item.messageId,item.attempt);
    assert.deepEqual(Object.keys(outbox),['outboxId','dedupeKey','payloadJson']);
    assert.equal(outbox.outboxId,item.outboxId);
    assert.equal(outbox.dedupeKey,`send-mail:${item.messageId}:${item.attempt}`);
    assert.equal(outbox.payloadJson,item.json);
    assert.equal(sha256(outbox.payloadJson),item.jsonSha256);
    assert.equal(Object.keys(JSON.parse(outbox.payloadJson)).join(','),'v,type,outboxId,messageId');
  }
});

test('mailOutbox keeps attempts distinct while the provider key spans all attempts',async()=>{
  const first=await mailOutbox('a'.repeat(24),0);
  const retry=await mailOutbox('a'.repeat(24),1);
  assert.notEqual(first.outboxId,retry.outboxId);
  assert.notEqual(first.dedupeKey,retry.dedupeKey);
  assert.notEqual(first.payloadJson,retry.payloadJson);
  assert.equal(mailProviderKey('a'.repeat(24)),`feed-mail/${'a'.repeat(24)}`);
});
