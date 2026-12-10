// What happens to a flagged message: it is blocked. It can't be sent; the sender sees why and can ask a
// moderator to review it. Shared by the browser client and the server so both decide the same way.
import { DOXXING_WITH } from './personal-info.js';

/** 'allow' or 'block'. */
export const decideAction = ({ flagged }) => (flagged ? 'block' : 'allow');

/** Adds 'doxxing' when a threatening or harassing message also shares a phone number, email or address. */
export function withDoxxing(labels = [], personalInfo = []) {
  if (!personalInfo.length || labels.includes('doxxing') || !labels.some((l) => DOXXING_WITH.includes(l))) return labels;
  return [...labels, 'doxxing'];
}
