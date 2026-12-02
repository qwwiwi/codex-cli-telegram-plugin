// Environment for a child process of a test that must never reach the network: every request goes to a closed local port.
const CLOSED = 'http://127.0.0.1:9'
export const NO_NETWORK = { HTTP_PROXY: CLOSED, HTTPS_PROXY: CLOSED, http_proxy: CLOSED, https_proxy: CLOSED, NO_PROXY: '', no_proxy: '' }
