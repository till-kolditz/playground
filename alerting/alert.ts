/*
    State machine

    states: inactive, active, firing

    state transitions:
        any -> inactive: alert is disabled by the user (outside evaluate_alert)
        inactive -> active: alert is enabled by the user (outside evaluate_alert)
        active -> firing: condition met (notify with alert severity)
        firing -> firing: condition still met (silent; possible extension: reminders)
        firing -> active: condition not met for recover_after evaluations in a row (notify with INFO)

    health transitions (never change the state):
        healthy -> no_data | error: after notify_after_failures failures in a row (notify with WARNING)
        no_data | error -> healthy: first successful query (notify with INFO)
*/

type MetricResult =
    | { kind: "value"; value: number; sample_count: number }
    | { kind: "no_data" }
    | { kind: "error"; message: string }

const AlertStates = ["inactive", "active", "firing"] as const
type AlertState = typeof AlertStates[number]

const AlertHealts = ["healthy", "no_data", "error"] as const
type AlertHealth = typeof AlertHealts[number]

type AlertRuntime = {
    state: AlertState
    health: AlertHealth
    ok_streak: number      // to prevent flapping between firing / resolved
    failure_streak: number // consecutive no_data or error results
    last_window_end: number | null
}

const ComparisonOperators = [">", ">=", "<", "<="] as const
type ComparisonOperator = typeof ComparisonOperators[number]

type Severity = "critical" | "warning" | "info"

// possible extensions: more operator (string ops) and threshold types (string, date, etc.)
type AlertCondition = {
    operator: ComparisonOperator
    threshold: number
}

type Alert = {
    id: string
    name: string
    description: string

    metric_definition_id: string

    filters: Record<string, string>
    window_ms: number

    evaluation_interval_ms: number
    condition: AlertCondition
    firing_severity: Severity

    min_samples: number            // for sums, set to 0
    recover_after: number          // consecutive evaluations with condition not met before firing -> active (flapping)
    notify_after_failures: number  // consecutive failures before health changes and a notification is sent
    no_data_as_zero: boolean       // when a sum without values is treated as 0 instead of no_data
}

type AlertNotification = {
    type: "fired" | "resolved" | "no_data" | "error" | "health_recovered"
    severity: Severity
    value?: number
}

function notify(alert: Alert, ar: AlertRuntime, n: AlertNotification) {
    console.log(`[NOTIFICATION] [${n.severity}] [${n.type}] ALERT: ${alert.name} (${alert.id}) HEALTH: ${ar.health} STATE: ${ar.state} VALUE: ${n.value}`)
}

function is_alert_condition_met(value: number, condition: AlertCondition): boolean {
    switch (condition.operator) {
        case ">":
            return value > condition.threshold
        case ">=":
            return value >= condition.threshold
        case "<":
            return value < condition.threshold
        case "<=":
            return value <= condition.threshold
    }
}

function metric_result_with_no_data_as_zero(raw: MetricResult, no_data_as_zero: boolean): MetricResult {
    return raw.kind === "no_data" && no_data_as_zero
        ? { kind: "value", value: 0, sample_count: 0 }
        : raw
}

// Pure function: neither ClickHouse nor PostgreSQL access in here.
// The caller loads prev and raw, then persists next and notifications.
function evaluate_alert(
    alert: Alert, prev: AlertRuntime, raw: MetricResult, window_end: number
): { next: AlertRuntime; notifications: AlertNotification[] } {
    {
        const is_disabled = prev.state === "inactive" // The alert may have been disabled after its job was queued
        const is_stale = prev.last_window_end !== null && window_end <= prev.last_window_end
        if (is_disabled || is_stale) return { next: prev, notifications: [] }
    }

    const result: MetricResult = metric_result_with_no_data_as_zero(raw, alert.no_data_as_zero)
    const next = { ...prev, last_window_end: window_end }
    const notifications: AlertNotification[] = []

    if (result.kind !== "value") {
        next.failure_streak = prev.failure_streak + 1
        next.ok_streak = 0
        if (next.failure_streak >= alert.notify_after_failures) {
            next.health = result.kind
            if (prev.health === "healthy") {
                notifications.push({ type: result.kind, severity: "warning" })
            }
        }
        return { next, notifications }
    }

    if (prev.health !== "healthy") {
        notifications.push({ type: "health_recovered", severity: "info" })
    }
    next.health = "healthy"
    next.failure_streak = 0

    if (result.sample_count < alert.min_samples) {
        next.ok_streak = 0
        return { next, notifications }
    }

    const value = result.value
    if (is_alert_condition_met(value, alert.condition)) {
        next.ok_streak = 0
        if (prev.state === "active") {
            next.state = "firing"
            notifications.push({ type: "fired", severity: alert.firing_severity, value })
        }
    } else if (prev.state !== "active") {
        next.ok_streak = prev.ok_streak + 1
        if (next.ok_streak >= alert.recover_after) {
            next.state = "active"
            next.ok_streak = 0
            notifications.push({ type: "resolved", severity: "info", value })
        }
    }
    return { next, notifications }
}

/*
TESTS
*/

function step(
    alert: Alert,
    raw: MetricResult,
    expected_state: AlertState,
    expected_notifications: AlertNotification["type"][] = [],
    window_end?: number // only for tests with an old window
) {
    // In production, this is the evaluation job in the worker. Before it:
    // [PostgreSQL] Scheduler claims due alerts (next_run_at <= now, not inactive)
    //              with FOR UPDATE SKIP LOCKED, advances next_run_at, enqueues jobs.
    //
    // [PostgreSQL] Worker loads the alert definition.
    // [ClickHouse] Worker queries events_core for value + sample_count -> `raw`.
    //              sample_count = 0 -> no_data, failure/timeout -> error.
    //              Runs BEFORE the transaction, so a slow query holds no row lock.

    now += MINUTE // test clock

    // [PostgreSQL] BEGIN; SELECT ... FROM alert_runtime WHERE alert_id = $1 FOR UPDATE
    const prev = runtimes_store.get(alert.id)
    if (!prev) throw new Error(`No runtime for ${alert.id}`)

    const { next, notifications } = evaluate_alert(alert, prev, raw, window_end ?? now)

    // [PostgreSQL] UPDATE alert_runtime SET ... WHERE alert_id = $1
    runtimes_store.set(alert.id, next)
    for (const n of notifications) {
        // [PostgreSQL] INSERT INTO notification_outbox ... (same transaction)
        notify(alert, next, n)
    }
    // [PostgreSQL] COMMIT: state and notifications are saved together or not at all.
    // Afterwards, a relay enqueues outbox rows and a consumer sends them to
    // Slack/webhook, then marks them as sent in PostgreSQL.

    const actual = `${next.state} [${notifications.map(n => n.type).join(", ")}]`
    const expected = `${expected_state} [${expected_notifications.join(", ")}]`
    if (actual !== expected) {
        failures++
        console.error(`[ASSERTION FAILED] ${alert.name}: expected ${expected}, actual ${actual}`)
    }
}

const MINUTE = 60_000
const runtimes_store = new Map<string, AlertRuntime>()
let now = Date.UTC(2026, 0, 1)
let failures = 0

const value = (v: number, sample_count = 100): MetricResult =>
({ kind: "value", value: v, sample_count })
const no_data: MetricResult = { kind: "no_data" }
const query_error: MetricResult = { kind: "error", message: "timeout" }

let test_alerts: Alert[] = [{
    id: "alert1",
    name: "High Agent Error Rate",
    description: "Triggered when agent error rate exceeds 10%.",
    metric_definition_id: "agent_error_rate",
    filters: { "host": "server1" },
    window_ms: 5 * MINUTE,
    evaluation_interval_ms: 1 * MINUTE,
    condition: {
        operator: ">=",
        threshold: 10
    },
    firing_severity: "warning",
    min_samples: 10,
    recover_after: 3,
    notify_after_failures: 3,
    no_data_as_zero: false
}, {
    id: "alert2",
    name: "Critical Agent Error Rate",
    description: "Triggered when agent error rate exceeds 30%.",
    metric_definition_id: "agent_error_rate",
    filters: { "host": "server1" },
    window_ms: 5 * MINUTE,
    evaluation_interval_ms: 1 * MINUTE,
    condition: {
        operator: ">=",
        threshold: 30
    },
    firing_severity: "critical",
    min_samples: 10,
    recover_after: 3,
    notify_after_failures: 3,
    no_data_as_zero: false
}]

function test(name: string, run: () => void, initial_state: AlertState = "active") {
    console.log(`\n[TEST] ${name}`)
    runtimes_store.clear()
    for (const alert of test_alerts) {
        runtimes_store.set(alert.id, {
            state: initial_state,
            health: "healthy",
            ok_streak: 0,
            failure_streak: 0,
            last_window_end: null,
        })
    }
    run()
}

const [warning, critical] = test_alerts

test("inactive alerts are not evaluated", () => {
    step(warning, value(50), "inactive")
    for (let i = 0; i < 3; i++) step(warning, value(5), "inactive")
    for (let i = 0; i < 3; i++) step(warning, query_error, "inactive")
}, "inactive")

test("different thresholds", () => {
    step(warning, value(12), "firing", ["fired"])
    step(critical, value(12), "active")
})

test("resolves only after 3 good values in a row", () => {
    step(warning, value(12), "firing", ["fired"])
    step(warning, value(5), "firing")
    step(warning, value(5), "firing")
    step(warning, value(12), "firing") // streak reset
    step(warning, value(5), "firing")
    step(warning, value(5), "firing")
    step(warning, value(5), "active", ["resolved"])
})

test("keeps silent while still firing", () => {
    step(warning, value(12), "firing", ["fired"])
    for (let i = 0; i < 10; i++) step(warning, value(12), "firing")
})

test("query errors do not resolve a firing alert", () => {
    step(warning, value(12), "firing", ["fired"])
    step(warning, query_error, "firing")
    step(warning, query_error, "firing")
    step(warning, query_error, "firing", ["error"])
    step(warning, query_error, "firing")
    step(warning, value(5), "firing", ["health_recovered"])
})

test("short data gap is silent", () => {
    step(warning, no_data, "active")
    step(warning, no_data, "active")
    step(warning, value(5), "active")
})

test("too few samples do not fire", () => {
    step(warning, value(50, 2), "active")
})

test("old window is ignored", () => {
    step(warning, value(5), "active")
    step(warning, value(50), "active", [], now - 5 * MINUTE)
})

if (failures > 0) throw new Error(`${failures} assertion(s) failed`)
console.log("\nAll tests passed")
