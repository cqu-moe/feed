import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  notificationInvoke,
  subscriptionCall,
  subscriptionsFixture,
  subscriptionsInvoke,
} from './helpers/subscriptions-fixture.mjs';

const now = Date.parse('2026-10-12T04:00:00.000Z');

test('subscription detail hides new notification content when feed access is revoked', async () => {
  for (const scenario of [
    { name: 'BFF feed.access revoked', revokeBff: true },
    { name: 'Auth RPC access revoked', revokeRpc: true },
  ]) {
    const { mf, login, revokeAccess, setPolicy } = await subscriptionsFixture({ clock: now });
    try {
      const created = await subscriptionsInvoke(mf, 'change', { id: 'access-owner' }, {
        requestId: `access-${scenario.revokeBff ? 'bff' : 'rpc'}`,
        name: '撤权访问订阅',
        sourceIds: ['jwc'],
        emailMode: 'immediate',
      });
      assert.equal(created.status, 200, JSON.stringify(created));
      const subscription = created.body.subscription;
      const cookie = await login('access-owner');
      const otherCookie = await login('access-other');

      assert.equal((await subscriptionCall(mf, `/api/subscriptions/${subscription.id}`)).status, 401);
      assert.equal((await subscriptionCall(mf, `/api/subscriptions/${subscription.id}`, { cookie: otherCookie })).status, 404);

      if (scenario.revokeBff) revokeAccess();
      if (scenario.revokeRpc) {
        await setPolicy('access-owner', { access: false, limit: { kind: 'limited', value: 10 } });
      }

      const eventId = await seedReadyEvent(mf, {
        id: 'aaaaaaaaaaaaaaaaaa990004',
        title: '撤权后新增通知标题',
        firstSeenAt: now + 30_000,
        readyAt: now + 120_000,
      });
      const enqueued = await notificationInvoke(mf, 'enqueueEvent', eventId);
      assert.equal(enqueued.status, 200, JSON.stringify(enqueued));
      const drained = await notificationInvoke(mf, 'replayMatchOutbox', 100);
      assert.equal(drained.status, 200, JSON.stringify(drained));

      const view = await subscriptionCall(mf, `/api/subscriptions/${subscription.id}`, { cookie });
      assert.equal(view.status, 200, JSON.stringify(view));
      assert.deepEqual(view.body.subscription.notificationMatches, [], JSON.stringify(view));
      assert.equal(view.body.subscription.effectiveStatus, 'access_revoked', JSON.stringify(view));
      assert.equal(view.body.subscription.name, '撤权访问订阅');
      assert.deepEqual(view.body.subscription.targetSourceIds, ['jwc']);
      assert.match(view.body.subscription.rssUrl, /^\/rss\?token=/);
    } finally {
      await mf.dispose();
    }
  }
});

async function seedReadyEvent(mf, { id, title, firstSeenAt, readyAt }) {
  const db = await mf.getD1Database('DB', 'feed');
  const manifestHash = createHash('sha256').update(`${id}:manifest`).digest('hex');
  await db.batch([
    db.prepare(`INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,status)
      VALUES (?,'jwc',?,?,'2026-10-12',?,'archived')`)
      .bind(id, `https://jwc.cqu.edu.cn/info/2026/${id}.htm`, title, firstSeenAt),
    db.prepare(`INSERT INTO article_sources(article_id,source_id,first_seen_at,last_seen_at,discovery_class,
        published_at,published_day,date_precision,source_timezone)
      VALUES (?,'jwc',?,?,'live',NULL,'2026-10-12','day','Asia/Shanghai')`)
      .bind(id, firstSeenAt, firstSeenAt),
    db.prepare(`INSERT INTO tasks(id,kind,business_key,source_id,article_id,payload_json,state,due_at,created_at,updated_at)
      VALUES (?,'capture',?,'jwc',?,'{}','succeeded',?,?,?)`)
      .bind(id, `capture:${id}`, id, readyAt, firstSeenAt, readyAt),
    db.prepare(`INSERT INTO artifact_objects(sha256,r2_key,byte_size,media_type,verified_at)
      VALUES (?,?,1,'application/json',?)`)
      .bind(manifestHash, `notifications/${id}/manifest.json`, firstSeenAt),
    db.prepare(`INSERT INTO article_revisions(id,article_id,revision_no,capture_task_id,observed_at,state,
        requirement_generation,requirement_count,manifest_object_hash,raw_fingerprint,semantic_fingerprint,change_kind,
        title,published_at,source_metadata_json,ready_at)
      VALUES (?,?,1,?,?,'ready',1,1,?,?,?,'baseline',?,?,'{}',?)`)
      .bind(
        id, id, id, firstSeenAt, manifestHash,
        createHash('sha256').update(`${id}:raw`).digest('hex'),
        createHash('sha256').update(`${id}:semantic`).digest('hex'),
        title, '2026-10-12', readyAt,
      ),
    db.prepare(`INSERT INTO content_events(id,revision_id,article_id,kind,observed_at,ready_at,history_only,
        date_state,payload_hash,created_at)
      VALUES (?,?,?,'initial',?,?,0,'verified',?,?)`)
      .bind(
        id, id, id, firstSeenAt, readyAt,
        createHash('sha256').update(`${id}:payload`).digest('hex'), readyAt,
      ),
    db.prepare(`INSERT INTO event_sources(event_id,source_id,article_source_first_seen_at,discovery_class,
        published_at,published_day,date_precision,source_timezone)
      VALUES (?,'jwc',?,'live',NULL,'2026-10-12','day','Asia/Shanghai')`)
      .bind(id, firstSeenAt),
  ]);
  return id;
}

test('shared subscription reads keep owner scope, revoked and deleted rows, and one recipient call per owner', async () => {
  const { mf, db, setPolicy, setPolicyService } = await subscriptionsFixture({ clock: now });
  const policyCalls = async () => (await setPolicyService({})).policyCalls;
  try {
    await setPolicy('read-owner', { access: true, limit: { kind: 'limited', value: 10 } });
    await setPolicy('other-owner', { access: true, limit: { kind: 'limited', value: 10 } });
    const created = await subscriptionsInvoke(mf, 'change', { id: 'read-owner' }, {
      requestId: 'shared-read-owner-subscription', name: '共享读取订阅', sourceIds: ['jwc'], emailMode: 'off',
    });
    assert.equal(created.status, 200, JSON.stringify(created));
    const own = created.body.subscription;
    const other = await subscriptionsInvoke(mf, 'change', { id: 'other-owner' }, {
      requestId: 'shared-read-other-subscription', name: '他人订阅', sourceIds: ['jwc'], emailMode: 'off',
    });
    assert.equal(other.status, 200, JSON.stringify(other));

    const foreign = await notificationInvoke(mf, 'readSubscription', own.id, 'other-owner');
    assert.equal(foreign.status, 200);
    assert.equal(foreign.body, null, 'owner scope must reject another owner before any runtime or target read');
    const invalid = await notificationInvoke(mf, 'readSubscription', 'not-an-id', 'read-owner');
    assert.equal(invalid.body, null);

    await db.prepare('UPDATE subscriptions SET rss_revoked_at=? WHERE id=?').bind(now, own.id).run();
    const revoked = await notificationInvoke(mf, 'readSubscription', own.id, 'read-owner');
    assert.equal(revoked.status, 200, JSON.stringify(revoked));
    assert.equal(revoked.body.rssUrl, null);
    assert.equal(revoked.body.rssStatus, 'rss_revoked');
    assert.equal(revoked.body.effectiveStatus, 'active');
    assert.deepEqual(revoked.body.targetSourceIds, ['jwc']);

    await db.prepare('UPDATE subscriptions SET deleted_at=?,deleted_source_ids_json=? WHERE id=?')
      .bind(now, JSON.stringify(['jwc']), own.id).run();
    const deleted = await notificationInvoke(mf, 'readSubscription', own.id, 'read-owner');
    assert.equal(deleted.status, 200, JSON.stringify(deleted));
    assert.equal(deleted.body.effectiveStatus, 'deleted');
    assert.deepEqual(deleted.body.savedSourceIds, ['jwc']);
    assert.equal(deleted.body.rssStatus, 'rss_revoked');

    await db.prepare('UPDATE subscriptions SET deleted_at=NULL,deleted_source_ids_json=?,rss_revoked_at=NULL WHERE id=?')
      .bind('[]', own.id).run();
    await setPolicyService({ outage: true, policyCalls: 0 });
    const outage = await notificationInvoke(mf, 'readSubscription', own.id, 'read-owner');
    assert.equal(outage.status, 200, JSON.stringify(outage));
    assert.equal(outage.body.effectiveStatus, 'auth_unavailable');
    assert.equal(outage.body.emailStatus, 'mail_off', 'mail_off is decided by emailMode before Auth state');
    assert.equal(outage.body.selected, false);
    assert.match(outage.body.rssUrl, /^\/rss\?token=/);
    await setPolicyService({ outage: false });

    const before = await policyCalls();
    const listed = await subscriptionsInvoke(mf, 'list', { id: 'read-owner' });
    assert.equal(listed.status, 200, JSON.stringify(listed));
    assert.equal(listed.body.subscriptions.length, 1);
    assert.equal(await policyCalls() - before, 1, 'listing reads Auth once for the single owner');

    const drained = await notificationInvoke(mf, 'assessDelivery', 'read-owner', 'aaaaaaaaaaaaaaaaaa990004');
    assert.equal(drained.status, 200, JSON.stringify(drained));
    assert.equal(await policyCalls() - before, 2, 'assessment adds one recipient lookup for its owner');
  } finally {
    await mf.dispose();
  }
});
