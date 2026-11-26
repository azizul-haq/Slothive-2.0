const { fmtDate } = require('./http');
const { getSetting } = require('./settings');

// Asia/Dhaka is UTC+6
function getNow() {
  return new Date();
}

function getDefaultDeadlineDays() {
  return getSetting('DEFAULT_DEADLINE_DAYS') || 3;
}

function parseDateTime(dateVal, timeVal) {
  if (!dateVal) return null;
  const dStr = dateVal instanceof Date ? fmtDate(dateVal) : String(dateVal).substring(0, 10);
  const tStr = timeVal ? String(timeVal).trim() : '00:00';
  const fullTime = tStr.length === 5 ? `${tStr}:00` : tStr;
  return new Date(`${dStr}T${fullTime}+06:00`);
}

function parseDeadline(deadlineVal) {
  if (!deadlineVal) return null;
  if (deadlineVal instanceof Date) return deadlineVal;
  // If string, handle 'YYYY-MM-DDTHH:mm' or 'YYYY-MM-DD HH:mm:ss'
  const str = String(deadlineVal).trim().replace(' ', 'T');
  if (str.includes('+') || str.endsWith('Z')) {
    return new Date(str);
  }
  return new Date(`${str}+06:00`);
}

function isDeadlinePassed(deadlineVal) {
  const deadline = parseDeadline(deadlineVal);
  if (!deadline) return false;
  return getNow() > deadline;
}

function isPresentationStarted(sessionDate, startTime) {
  const start = parseDateTime(sessionDate, startTime);
  if (!start) return true;
  return getNow() >= start;
}

function isSlotEnded(sessionDate, endTime) {
  const end = parseDateTime(sessionDate, endTime);
  if (!end) return false;
  return getNow() >= end;
}

function getDhakaDateAndTime() {
  const now = getNow();
  const today = fmtDate(now);
  const nowTime = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Dhaka', hour12: false }).substring(0, 5);
  return { today, nowTime, now };
}

function getRemainingMs(deadlineVal) {
  const deadline = parseDeadline(deadlineVal);
  if (!deadline) return 0;
  const diff = deadline.getTime() - getNow().getTime();
  return diff > 0 ? diff : 0;
}

function formatRemainingTime(ms) {
  if (ms <= 0) return 'Deadline passed';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);

  if (days > 0) {
    return `${days}d ${hours}h left`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m left`;
  }
  return `${minutes}m left`;
}

/**
 * Derives submission status:
 * - 'Submitted' if non-draft submission exists
 * - 'Missed' if no submission exists (or only draft) and deadline has passed
 * - 'Not Submitted' if no submission exists (or only draft) and deadline has not passed
 */
function deriveStatus(submissionRow, deadlineVal) {
  if (!submissionRow) {
    return isDeadlinePassed(deadlineVal) ? 'Missed' : 'Not Submitted';
  }
  const isDraft = submissionRow.IS_DRAFT === 1 || submissionRow.isDraft === true || submissionRow.status === 'draft';
  const hasSub = (submissionRow.SUBMISSION_ID != null || submissionRow.submissionId != null || submissionRow.submittedAt != null || submissionRow.IS_DRAFT === 0 || submissionRow.isDraft === false) && !isDraft;
  if (hasSub) {
    const subTime = submissionRow.SUBMITTED_AT || submissionRow.submittedAt || submissionRow.submitted_at;
    const deadline = parseDeadline(deadlineVal);
    if (subTime && deadline && new Date(subTime).getTime() > deadline.getTime()) {
      return 'Late';
    }
    return 'Submitted';
  }

  const passed = isDeadlinePassed(deadlineVal);
  if (passed) return 'Missed';
  return 'Not Submitted';
}

/**
 * Maps a presentation booking to its UI presentation tab:
 * - 'upcoming': Presentation has not yet occurred (slot has not ended)
 * - 'pending_submission': Presentation ended, but deliverables pending or revision required
 * - 'submitted': Deliverables submitted (submitted, under_review, resubmitted, reviewed, completed)
 * - 'past': Presentation concluded and submission deadline expired or cancelled
 */
function mapPresentationTab(item) {
  const isCancelled = item.bookingStatus === 'cancelled';
  if (isCancelled) return 'past';

  const isEnded = isSlotEnded(item.sessionDate, item.endTime);
  const isPassed = isDeadlinePassed(item.deadline);

  if (!isEnded) return 'upcoming';

  const subStatus = (item.submissionStatus || item.status || '').toLowerCase().replace(' ', '_');
  const isSubmittedOrReviewed = ['submitted', 'under_review', 'resubmitted', 'reviewed', 'completed'].includes(subStatus);

  if (isSubmittedOrReviewed && subStatus !== 'revision_required') {
    return 'submitted';
  }

  if (subStatus === 'revision_required' || !isPassed) {
    return 'pending_submission';
  }

  return 'past';
}

module.exports = {
  getNow,
  parseDateTime,
  parseDeadline,
  isDeadlinePassed,
  isPresentationStarted,
  isSlotEnded,
  getDhakaDateAndTime,
  getRemainingMs,
  formatRemainingTime,
  deriveStatus,
  mapPresentationTab,
  getDefaultDeadlineDays,
};
