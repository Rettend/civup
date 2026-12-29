// Only deliberate, pre-write eligibility failures carry this internal marker.
// Transport errors, commit failures, and receipt failures must remain recoverable.
const FAILURE_HEADER = 'x-civup-admission-failure'
const ELIGIBILITY_UNAVAILABLE = 'eligibility-unavailable'

export function eligibilityUnavailableResponse(error: string): Response {
  return Response.json(
    { error },
    {
      status: 503,
      headers: { [FAILURE_HEADER]: ELIGIBILITY_UNAVAILABLE },
    },
  )
}

export function isEligibilityUnavailableResponse(response: Response): boolean {
  return response.status === 503 && response.headers.get(FAILURE_HEADER) === ELIGIBILITY_UNAVAILABLE
}

export function publicAdmissionResponse(response: Response): Response {
  if (!response.headers.has(FAILURE_HEADER)) return response
  const headers = new Headers(response.headers)
  headers.delete(FAILURE_HEADER)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
