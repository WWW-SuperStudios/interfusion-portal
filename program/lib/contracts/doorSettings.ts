// Machine-scoped fields are resolved with the other server settings, including policy locks.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const seconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(10));
const interval = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60000 }));
const positive = Schema.Finite.check(Schema.isGreaterThan(0));
const percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const mac = Schema.Literals([1, 2, 4]);
const refusal = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());
const reason = Schema.NullOr(refusal);
const kinds = Schema.Record(
  Schema.String,
  Schema.Struct({
    disk_mb: Schema.optionalKey(nonnegative),
    background: Schema.optionalKey(Schema.Boolean),
    refuse: Schema.optionalKey(refusal),
  }),
);

export const doorFields = {
  /**
   * After so long without output, processor time or a program of its own that has any, a command is
   * taken for hung. Ten minutes: the longest Claude lets one shell call take, so nothing an agent
   * still waits for is ended sooner, and five times the longest silence measured of one that worked.
   */
  doorStillSeconds: seconds.pipe(Schema.withDecodingDefault(Effect.succeed(600))),
  doorReservePercent: percent.pipe(Schema.withDecodingDefault(Effect.succeed(10))),
  doorMemoryPressureMax: percent.pipe(Schema.withDecodingDefault(Effect.succeed(10))),
  doorIoPressureMax: percent.pipe(Schema.withDecodingDefault(Effect.succeed(40))),
  doorCpuPressureMax: percent.pipe(Schema.withDecodingDefault(Effect.succeed(60))),
  doorDiskMinFreeGb: positive.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  doorDiskHorizonMinutes: positive.pipe(Schema.withDecodingDefault(Effect.succeed(15))),
  doorWindowsMemoryMax: percent.pipe(Schema.withDecodingDefault(Effect.succeed(90))),
  doorMacPressureMax: mac.pipe(Schema.withDecodingDefault(Effect.succeed(2 as const))),
  doorKillGraceSeconds: nonnegative.pipe(Schema.withDecodingDefault(Effect.succeed(3))),
  doorCpuWindowMs: interval.pipe(Schema.withDecodingDefault(Effect.succeed(5000))),
  doorCpuBusyPercent: percent.pipe(Schema.withDecodingDefault(Effect.succeed(85))),
  doorCpuPausePerCore: positive.pipe(Schema.withDecodingDefault(Effect.succeed(3))),
  doorPauseDwellMs: nonnegative.pipe(Schema.withDecodingDefault(Effect.succeed(30000))),
  doorRecurringMinutes: Schema.NullOr(nonnegative).pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  doorDiskResumeMb: nonnegative.pipe(Schema.withDecodingDefault(Effect.succeed(512))),
  doorSampleMs: interval.pipe(Schema.withDecodingDefault(Effect.succeed(1000))),
  doorStaleMs: interval.pipe(Schema.withDecodingDefault(Effect.succeed(7000))),
  doorMaxSleepSeconds: Schema.NullOr(nonnegative).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  doorRemoteShellRefusal: reason.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  doorBrowserRefusal: reason.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  doorSetupRefusal: reason.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  doorTestRefusal: reason.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  doorFullTestRefusal: reason.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  doorKinds: kinds.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        command: { background: false },
      }),
    ),
  ),
};
export const doorPatchFields = {
  doorStillSeconds: Schema.optionalKey(seconds),
  doorReservePercent: Schema.optionalKey(percent),
  doorMemoryPressureMax: Schema.optionalKey(percent),
  doorIoPressureMax: Schema.optionalKey(percent),
  doorCpuPressureMax: Schema.optionalKey(percent),
  doorDiskMinFreeGb: Schema.optionalKey(positive),
  doorDiskHorizonMinutes: Schema.optionalKey(positive),
  doorWindowsMemoryMax: Schema.optionalKey(percent),
  doorMacPressureMax: Schema.optionalKey(mac),
  doorKillGraceSeconds: Schema.optionalKey(nonnegative),
  doorCpuWindowMs: Schema.optionalKey(interval),
  doorCpuBusyPercent: Schema.optionalKey(percent),
  doorCpuPausePerCore: Schema.optionalKey(positive),
  doorPauseDwellMs: Schema.optionalKey(nonnegative),
  doorRecurringMinutes: Schema.optionalKey(Schema.NullOr(nonnegative)),
  doorDiskResumeMb: Schema.optionalKey(nonnegative),
  doorSampleMs: Schema.optionalKey(interval),
  doorStaleMs: Schema.optionalKey(interval),
  doorMaxSleepSeconds: Schema.optionalKey(Schema.NullOr(nonnegative)),
  doorRemoteShellRefusal: Schema.optionalKey(reason),
  doorBrowserRefusal: Schema.optionalKey(reason),
  doorSetupRefusal: Schema.optionalKey(reason),
  doorTestRefusal: Schema.optionalKey(reason),
  doorFullTestRefusal: Schema.optionalKey(reason),
  doorKinds: Schema.optionalKey(kinds),
};
export const DoorSettings = Schema.Struct(doorFields);
export type DoorSettings = typeof DoorSettings.Type;
export const decodeDoorSettings = Schema.decodeUnknownSync(DoorSettings);
export const doorDefaults = decodeDoorSettings({});
