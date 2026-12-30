import { validFirmwareVersion } from '../../mobile/src/lamps.js';

const hex = /^(?!0+$)[0-9a-f]{64}$/;
const jobId = /^[0-9a-f]{32}$/;
const exactRoute = 3;
const contractVersion = 2;
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function deviceUpdateArtifact(value) {
  if (!validFirmwareVersion(value?.version) || !integer(value.size, 288, 2031616) ||
      typeof value.sha256 !== 'string' || !hex.test(value.sha256)) return null;
  return Object.freeze({ version: value.version, size: value.size, sha256: value.sha256 });
}

export function sameUpdateArtifact(a, b) {
  return Boolean(a && b && a.version === b.version && a.size === b.size && a.sha256 === b.sha256);
}

export function validDeviceUpdateJob(value) {
  return typeof value?.jobId === 'string' && jobId.test(value.jobId) && Boolean(deviceUpdateArtifact(value));
}

export function newDeviceUpdateJob(artifact) {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Object.freeze({ jobId: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(''), ...artifact });
}

export function deviceUpdateJobForm(id, job) {
  return new URLSearchParams({ jobId: job.jobId, targetId: id, ownerId: id, route: exactRoute,
    version: job.version, size: job.size, sha256: job.sha256 }).toString();
}

export function deviceUpdateJobPath(job) {
  return `/api/firmware/job?jobId=${job.jobId}&updateJobContract=${contractVersion}`;
}

export function deviceUpdateReceipt(value, id, job) {
  const receipt = value?.updateJob;
  if (value?.deviceId !== id || value.updateJobContractVersion !== contractVersion ||
      receipt?.version !== contractVersion || receipt.storageReady !== true || receipt.jobId !== job.jobId ||
      receipt.targetId !== id || receipt.ownerId !== id || receipt.route !== exactRoute || receipt.target !== job.version ||
      receipt.size !== job.size || receipt.sha256 !== job.sha256 || receipt.totalBytes !== job.size ||
      !integer(receipt.revision, 1, 0xfffffffe) || !integer(receipt.state, 1, 7) || !integer(receipt.error, 0, 255) ||
      !integer(receipt.confirmedBytes, 0, job.size) || receipt.terminal !== (receipt.state >= 5) ||
      (receipt.state === 6) !== (receipt.error > 0) || (receipt.state <= 2 && receipt.confirmedBytes !== 0) ||
      ([4, 5, 7].includes(receipt.state) && receipt.confirmedBytes !== job.size)) return null;
  return Object.freeze({ ...job, state: receipt.state, error: receipt.error });
}
