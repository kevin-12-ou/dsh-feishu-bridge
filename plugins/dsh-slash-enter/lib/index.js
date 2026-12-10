/**
 * Host half of dsh-slash-enter.
 *
 * The whole behaviour lives in the browser bundle (./client.js): it registers a
 * "/" trigger source that (a) swallows a bare "/" submission and (b) claims
 * "/steer <text>" and delivers that text through the session face with
 * mode: "steer". This host row exists only so Cordis can mount the package;
 * it registers nothing.
 */
export const name = 'dsh-slash-enter'

export function apply() {}
