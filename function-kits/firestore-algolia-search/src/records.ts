/* Copyright 2021 Algolia. Adapted from firestore-algolia-search 1.3.0.
 * Licensed under the Apache License, Version 2.0; see ../LICENSE.
 */
import stagingSchema from './staging-search.json';
import { DocumentReference, DocumentSnapshot, GeoPoint, Timestamp } from 'firebase-admin/firestore';

/** This document can never be stored as it is. Retrying will not help until it changes. */
export class RecordRejected extends Error {}

export interface RecordConfig {
  fields: string;
  altObjectId: string;
  transformFunction: string;
  location: string;
  projectId: string;
}
export const fields = (value: string): string[] => value.split(/[ ,]+/).filter(Boolean);
export function objectId(snapshot: DocumentSnapshot, alternate: string): string {
  const value = alternate === '(path)' ? snapshot.ref.path : alternate ? snapshot.get(alternate) : snapshot.id;
  if (typeof value !== 'string' || !value) throw new Error(`Invalid Algolia objectID for ${snapshot.ref.path}`);
  return value;
}
export function processValue(field: string, value: unknown): [string, unknown] {
  if (value instanceof Timestamp) return [field, value.toMillis()];
  if (value instanceof DocumentReference) return [field, value.path];
  if (value instanceof GeoPoint) return ['_geoloc', { lat: value.latitude, lng: value.longitude }];
  if (Array.isArray(value)) return [field, value.map((item) => processValue('', item)[1])];
  if (value && typeof value === 'object') return [field, processData(value as Record<string, unknown>)];
  return [field, value];
}
export function processData(data: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [field, input] of Object.entries(data)) {
    const [key, value] = processValue(field, input);
    if (value !== undefined && value !== null) output[key] = value;
  }
  return output;
}
function scalarLeaf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scalarLeaf).filter((item) => item !== undefined);
  return ['string', 'number', 'boolean'].includes(typeof value) ? value : undefined;
}
/** Stage records are a leaf whitelist, including nested objects and arrays. */
function projectFields(value: unknown, paths: string[][]): unknown {
  if (Array.isArray(value)) return value.map((item) => projectFields(item, paths));
  if (!value || typeof value !== 'object') return undefined;
  const output: Record<string, unknown> = {};
  const groups = new Map<string, string[][]>();
  for (const [head, ...tail] of paths) {
    if (['__proto__', 'prototype', 'constructor'].includes(head)) throw new Error('Unsafe search field');
    groups.set(head, [...(groups.get(head) ?? []), tail]);
  }
  for (const [name, tails] of groups) {
    const input = (value as Record<string, unknown>)[name];
    const selected = tails.some((tail) => !tail.length) ? scalarLeaf(input) : projectFields(input, tails);
    if (selected !== undefined && selected !== null) output[name] = selected;
  }
  return output;
}
export function stagingRecordPolicy(
  projectId: string,
  collectionPath: string
): 'allowlist' | 'empty-private' | undefined {
  if (projectId !== stagingSchema.projectId) return undefined;
  const instance = stagingSchema.instances.find((row) => row.collectionPath === collectionPath);
  if (!instance) throw new Error('Unapproved staging search collection');
  return instance.recordPolicy as 'allowlist' | 'empty-private';
}
export async function extract(
  snapshot: DocumentSnapshot,
  config: RecordConfig
): Promise<Record<string, unknown> & { objectID: string }> {
  const selected = fields(config.fields);
  const collection = snapshot.ref.path.split('/').slice(0, -1).join('/');
  const policy = stagingRecordPolicy(config.projectId, collection);
  if (policy === 'empty-private') throw new Error('The staging users index must remain empty/private');
  const schema = policy && stagingSchema.instances.find((row) => row.collectionPath === collection)!;
  if (
    schema &&
    (config.transformFunction ||
      config.altObjectId ||
      JSON.stringify([...selected].sort()) !== JSON.stringify([...schema.fields].sort()))
  ) {
    throw new Error('Staging search requires the exact reviewed field whitelist and identity policy');
  }
  const data = schema
    ? (projectFields(
        snapshot.data() ?? {},
        selected.map((field) => field.split('.'))
      ) as Record<string, unknown>)
    : selected.length
    ? Object.fromEntries(selected.map((field) => [field, snapshot.get(field)]))
    : snapshot.data() ?? {};
  let payload = { ...processData(data), objectID: objectId(snapshot, config.altObjectId), path: snapshot.ref.path };
  if (config.transformFunction) {
    const response = await fetch(
      `https://${config.location}-${config.projectId}.cloudfunctions.net/${config.transformFunction}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: payload }),
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!response.ok) throw new Error(`Algolia transform failed with HTTP ${response.status}`);
    const body = (await response.json()) as { result?: unknown };
    if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result))
      throw new Error('Algolia transform returned no record');
    payload = { ...body.result, objectID: payload.objectID, path: payload.path };
  }
  if (Buffer.byteLength(JSON.stringify(payload)) >= 102400)
    throw new RecordRejected(`Algolia record is too large: ${snapshot.ref.path}`);
  return payload;
}
