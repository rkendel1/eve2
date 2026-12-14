---
"eve": minor
---

The eve channel accepts observations only when the person's consent covers them: `eveChannel({ observationAccess })` decides each message that carries an `observation`, which now records the `consentId` it was captured under.

Without `observationAccess`, a message with observations is refused with `403 observations_not_authorized`; a policy that throws refuses it with `503`. A text part can carry an `observation` too, and `LiveDelegate` sends the words heard as one when given `microphoneConsentId`, so speech is checked like a camera frame. Observations are new in this release, so no released behavior changes.
