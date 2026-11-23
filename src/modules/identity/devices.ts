/**
 * Which registered devices are phones a push can reach (Final-QA F-4).
 *
 * Older mobile builds registered a stand-in token, `placeholder-<uuid v4>`, wherever they had no push provider token:
 * the web build, iOS until it is registered in Firebase, or Android when Firebase did not start (mobile
 * `PlaceholderPushTokenSource`). The app now registers real FCM tokens only, but rows from browsers that never sign in
 * again stay. Such a row records that an installation signed in; it is not a phone. A push to it can never arrive (FCM refuses it), so it never counts as "sent to a phone", as a
 * device in an audience count, or as a resident who has a device.
 */
const PLACEHOLDER_PREFIX = 'placeholder-';

export const isPlaceholderPushToken = (token: string): boolean => token.startsWith(PLACEHOLDER_PREFIX);

/** The rows a push can actually be sent to. */
export const phoneDevices = <T extends { push_token: string }>(rows: readonly T[]): T[] =>
  rows.filter((d) => !isPlaceholderPushToken(d.push_token));
