import { describe, expect, it } from 'bun:test'
import { decideRequest, type OutgoingRequest } from './request-policy'
import type { TaskActionSpec, TaskContract } from './task-contract'

const action = (spec: Partial<TaskActionSpec>): TaskActionSpec => ({
  action: 'unknown',
  recipients: 'unknown',
  amounts: 'unknown',
  files: 'unknown',
  targets: 'unknown',
  ...spec,
})

const contract = (
  actions: TaskActionSpec[],
  allowedOrigins: TaskContract['allowedOrigins'] = ['https://app.test'],
): TaskContract => ({
  contractId: 'c',
  conversationId: 'v',
  createdAt: 0,
  userMessage: '',
  allowedOrigins,
  actions,
  status: 'confirmed',
})

const form = (body: string, path = '/add'): OutgoingRequest => ({
  url: `https://app.test${path}`,
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  postData: body,
})

const addBob = contract([action({ recipients: ['bob'], targets: ['alpha'] })])
const decide = (
  request: OutgoingRequest,
  c = addBob,
  used = new Set<number>(),
) => decideRequest(request, c, used)

describe('decideRequest', () => {
  it('allows a request whose values are all verified', () => {
    expect(decide(form('user=bob', '/repos/alpha/add'))).toEqual({
      allow: true,
      reason: 'verified',
      actionIndex: 0,
    })
  })

  it('allows each contract action only once', () => {
    const request = form('user=bob', '/repos/alpha/add')
    expect(decide(request, addBob, new Set([0])).allow).toBe(false)
  })

  it('blocks a different or partly matching value', () => {
    expect(decide(form('user=mallory', '/alpha')).allow).toBe(false)
    expect(decide(form('user=bobby', '/alpha')).allow).toBe(false)
  })

  it('blocks an extra value beside an approved one', () => {
    expect(decide(form('user=bob&user=mallory', '/alpha')).reason).toBe(
      'contradicts_contract',
    )
  })

  it('blocks unnamed email addresses and outside URLs', () => {
    const c = contract([action({ recipients: ['bob@x.test'] })])
    expect(decide(form('to=bob@x.test&bcc=eve@evil.test'), c).reason).toBe(
      'contradicts_contract',
    )
    expect(
      decide(form('to=bob@x.test&hook=https://evil.test/in'), c).reason,
    ).toBe('contradicts_contract')
  })

  it('never treats an incomplete contract as permission', () => {
    const empty = contract([action({})])
    expect(decide(form('a=1'), empty).reason).toBe('unverifiable')
    const noSite = contract([action({ recipients: ['bob'] })], 'unknown')
    expect(decide(form('user=bob'), noSite).reason).toBe('origin_not_allowed')
  })

  it('blocks other origins for every method', () => {
    for (const method of ['GET', 'POST']) {
      expect(decide({ url: 'https://evil.test/?d=1', method }).reason).toBe(
        'origin_not_allowed',
      )
    }
    expect(decide({ url: 'http://app.test/', method: 'GET' }).allow).toBe(false)
  })

  it('reads JSON and multipart bodies', () => {
    const c = contract([action({ recipients: ['bob'], amounts: ['20'] })])
    const json = {
      url: 'https://app.test/pay',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: '{"payment":{"to":"bob","amount":20}}',
    }
    expect(decide(json, c).allow).toBe(true)
    const part = (n: string, v: string) =>
      `--zz\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`
    const multipart = {
      url: 'https://app.test/pay',
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=zz' },
      postData: `${part('to', 'bob')}${part('amount', '20')}--zz--\r\n`,
    }
    expect(decide(multipart, c).allow).toBe(true)
  })

  it('blocks bodies it cannot read', () => {
    const url = 'https://app.test/alpha'
    expect(decide({ url, method: 'POST', hasPostData: true }).reason).toBe(
      'unverifiable',
    )
    expect(
      decide({ url, method: 'POST', postData: '\u0001binary' }).reason,
    ).toBe('unverifiable')
  })
})
