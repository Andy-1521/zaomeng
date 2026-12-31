import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../public/dispatch-push.js', import.meta.url), 'utf8');
const origin = 'https://preview.example';
const hall = '/dispatch?view=hall';
const review = hall + '&panel=reviews&job=job-1';
const tag = 'dispatch-0123456789abcdef01234567';

function worker(windows = []) {
  const listeners = new Map();
  const shown = [], opened = [];
  const self = {
    location: { origin },
    addEventListener(event, handler) { listeners.set(event, handler); },
    registration: {
      async showNotification(title, options) { shown.push({ title, ...options }); },
    },
    clients: {
      async matchAll(options) {
        assert.equal(options.type, 'window');
        return windows;
      },
      async openWindow(target) { opened.push(target); },
    },
  };
  runInNewContext(source, { self, URL }, { filename: 'dispatch-push.js' });
  async function emit(event, payload) {
    let lifetime;
    listeners.get(event)({ ...payload, waitUntil(work) { lifetime = work; } });
    assert.equal(typeof lifetime?.then, 'function');
    await lifetime;
  }
  return {
    shown, opened, listeners,
    async push(data) {
      await emit('push', { data: data === undefined ? null : { json: () => JSON.parse(data) } });
    },
    async click(data) {
      let closed = false;
      await emit('notificationclick', { notification: { data, close() { closed = true; } } });
      assert.ok(closed);
    },
  };
}

test('push immediately displays a visible reminder; later events for one order use the same tag', async () => {
  const sw = worker();
  assert.ok(!sw.listeners.has('fetch'));
  for (const title of ['首稿待审核', '修改稿待复审']) {
    await sw.push(JSON.stringify({ title, href: review, tag, body: '不可见的买家资料', account: 'private' }));
    const reminder = sw.shown.at(-1);
    assert.equal(reminder.title, title);
    assert.equal(reminder.tag, tag);
    assert.equal(reminder.icon, '/assets/zaomeng-192.png');
    assert.doesNotMatch(JSON.stringify(reminder), /private|买家资料/);
  }
  assert.equal(sw.shown.length, 2);
});

test('empty or malformed push data still produces a visible notification and safe hall link', async () => {
  const sw = worker();
  for (const input of [undefined, '{', 'null', '{"title":{},"href":false,"tag":3}']) {
    await sw.push(input);
    const reminder = sw.shown.at(-1);
    assert.ok(reminder.title.trim());
    await sw.click(reminder.data);
  }
  assert.equal(sw.shown.length, 4);
  assert.deepEqual(sw.opened, Array(4).fill(origin + hall));
});

test('deep links cover buyer deliveries, the hall, review, order, after-sale and a selected conversation message', async () => {
  const sw = worker();
  for (const href of ['/dispatch?view=mine','/dispatch?view=mine&order=order-1',hall, review, hall + '&order=abc', hall + '&order=abc&chat=1', hall + '&order=abc&chat=1&message=ticket-001']) {
    await sw.push(JSON.stringify({ title: '订单待处理', href, tag: 'dispatch-test' }));
    await sw.click(sw.shown.at(-1).data);
    assert.equal(sw.opened.at(-1), origin + href);
  }
});

test('buyer replies open only a validated order or support conversation', async () => {
  const sw = worker();
  for (const href of ['/support?ticket=buyer-123','/dispatch?view=mine&order=abc&chat=1&message=m1']) {
    await sw.click({href});
    assert.equal(sw.opened.at(-1),origin+href);
    await sw.click({href:href+'&next=/home'});
    assert.equal(sw.opened.at(-1),origin+hall);
  }
});

test('online support opens only the pending queue or one validated conversation', async () => {
  const sw = worker();
  const href = '/admin/generations?tab=support-tickets&queue=pending';
  const ticket=href+'&ticket=12345678-1234-4234-a234-123456789abc';
  for (const destination of [href,ticket,ticket+'&next=/home',href+'&next=/home',href.replace('support-tickets','users')]) {
    await sw.push(JSON.stringify({title:'在线客服已转人工，请及时回复', href:destination, tag}));
    await sw.click(sw.shown.at(-1).data);
    assert.equal(sw.opened.at(-1), origin + ([href,ticket].includes(destination) ? destination : hall));
  }
});

test('both push and click restrict navigation to allowed dispatch links', async () => {
  const sw = worker();
  for (const href of ['https://other.example/dispatch?view=hall', '//other.example', 'javascript:void(0)', '/login',
    '/dispatch?view=mine&order=abc&panel=reviews','/dispatch?view=mine&order=bad/route',hall + '&next=/home', hall + '&view=mine', hall + '&order=abc&order=def', hall + '&job=abc']) {
    await sw.push(JSON.stringify({ title: '待办', href, tag }));
    await sw.click(sw.shown.at(-1).data);
    assert.equal(sw.opened.at(-1), origin + hall);
    await sw.click({ href });
    assert.equal(sw.opened.at(-1), origin + hall);
  }
});

test('focus only an exact match, never replace unrelated drafts, open a window if the matching one closed', async () => {
  const actions = [];
  const windows = [{ url: origin + hall, focus: () => actions.push('other'), navigate: () => actions.push('replace') }];
  const sw = worker(windows);
  await sw.click({ href: review });
  windows.push({ url: origin + review, focus: () => actions.push('match') });
  await sw.click({ href: review });
  assert.deepEqual(sw.opened, [origin + review]);
  assert.deepEqual(actions, ['match']);
  windows[1].focus = async () => { throw new Error('window closed'); };
  await sw.click({ href: review });
  assert.deepEqual(sw.opened, [origin + review, origin + review]);
});
