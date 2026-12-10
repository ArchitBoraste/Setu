// Why the camera could not be used, and what the scanner says about it.
// Apart from scanRules.js so these sentences load with the lazy ScanScreen
// chunk, not with the app shell. Pure: client/test/scanRules.test.js.

/**
 * Which camera failures the screen explains, from a getUserMedia error. Each
 * one offers typing the code instead.
 */
export const CAMERA_PROBLEM = Object.freeze({
  DENIED: "denied",
  NO_CAMERA: "no_camera",
  BUSY: "busy",
  UNSUPPORTED: "unsupported",
  // The fallback decoder is not on this phone: offline, and never fetched.
  DECODER: "decoder",
  OTHER: "other",
});

export function cameraProblemOf(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return CAMERA_PROBLEM.DENIED;
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return CAMERA_PROBLEM.NO_CAMERA;
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return CAMERA_PROBLEM.BUSY;
    case "TypeError":
      return CAMERA_PROBLEM.UNSUPPORTED;
    default:
      return CAMERA_PROBLEM.OTHER;
  }
}

export const CAMERA_MESSAGES = Object.freeze({
  [CAMERA_PROBLEM.DENIED]:
    "Setu is not allowed to use the camera. Allow the camera for this site in the browser's settings, or type the code instead.",
  [CAMERA_PROBLEM.NO_CAMERA]: "No camera was found on this device. Type the code instead.",
  [CAMERA_PROBLEM.BUSY]: "The camera is being used by another app. Close it and try again, or type the code instead.",
  [CAMERA_PROBLEM.UNSUPPORTED]: "This browser cannot use the camera here. Type the code instead.",
  [CAMERA_PROBLEM.DECODER]:
    "The code reader has not been downloaded to this phone yet. Open Setu once while online, or type the code instead.",
  [CAMERA_PROBLEM.OTHER]: "The camera could not be started. Type the code instead.",
});
