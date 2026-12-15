/**
 * 0.6.5 问题 1 的测试公共件：per-request 令牌。
 *
 * 宿主启动时会生成随机令牌注入 index.html；测试里通过
 * `apply(ctx, { __testHttpToken: TEST_HTTP_TOKEN })` 固定成这个值，
 * 再把 `x-dsh-mcloud-token` 挂到每个请求上。
 *
 * 注意：`__testHttpToken` 只给测试用，生产代码不会读它（也没有文档会建议用户写它）。
 */
export const TEST_HTTP_TOKEN = 'test-http-token-0.6.5'
export const HTTP_TOKEN_HEADER = 'x-dsh-mcloud-token'

/** 把令牌并进请求头（不覆盖调用方显式传入的值）。 */
export function withToken(headers = {}, token = TEST_HTTP_TOKEN) {
  if (!headers[HTTP_TOKEN_HEADER]) headers[HTTP_TOKEN_HEADER] = token
  return headers
}
