import assert from 'node:assert/strict';
import { auth } from '../database/firebase';
import { authService, AuthService } from '../services/rbac/AuthService.service';
import { TenantService } from '../services/TenantService';
import { tenantDbManager } from '../database/TenantDatabaseManager';
import { useTenantStore } from '@/shared/stores/tenantStore';
import type { AuditActor } from '@/shared/types';

type TestResult = { id: string; title: string; passed: boolean; error?: string };

export class High06AuthTenantInitRaceTestSuite {
  static async runAll(): Promise<{ total: number; passed: number; failed: number; results: TestResult[] }> {
    const results: TestResult[] = [];
    const tenantService = TenantService.getInstance();
    const originalWait = authService.waitForAuthReady;
    const originalGetActor = authService.getActiveActor;
    const originalSwitchLocal = tenantService.switchToLocalMode;
    const originalOpen = tenantDbManager.openTenantDatabase;
    const originalClose = tenantDbManager.closeCurrentDatabase;
    const originalGetState = useTenantStore.getState;
    const actorLocal: AuditActor = {
      id: 'user_local_default',
      name: 'HIGH-06 Local',
      role: 'owner',
      email: 'local@hisabati.app',
    };
    const cloudActor: AuditActor = {
      id: 'high06-firebase-user',
      name: 'HIGH-06 Cloud',
      role: 'pending_membership',
    };

    let actor: AuditActor = actorLocal;
    let localSwitchCalls = 0;
    let openCalls: Array<{ id: string; options?: unknown }> = [];
    let closeCalls = 0;
    let contextCalls: unknown[] = [];
    let loadingCalls: boolean[] = [];
    let errorCalls: unknown[] = [];

    const resetObservations = () => {
      localSwitchCalls = 0;
      openCalls = [];
      closeCalls = 0;
      contextCalls = [];
      loadingCalls = [];
      errorCalls = [];
    };

    const fakeStore = {
      setLoading: (value: boolean) => loadingCalls.push(value),
      setContext: (value: unknown) => contextCalls.push(value),
      setError: (value: unknown) => errorCalls.push(value),
      activeOrganization: null,
      currentMembership: null,
      isLocalMode: false,
    };

    const check = async (id: string, title: string, fn: () => Promise<void>) => {
      try {
        await fn();
        results.push({ id, title, passed: true });
      } catch (error: any) {
        results.push({ id, title, passed: false, error: error?.message || String(error) });
      }
    };

    try {
      (authService as any).waitForAuthReady = originalWait;
      (authService as any).getActiveActor = () => actor;
      (tenantService as any).switchToLocalMode = async () => { localSwitchCalls++; };
      (tenantDbManager as any).openTenantDatabase = async (id: string, options?: unknown) => {
        openCalls.push({ id, options });
      };
      (tenantDbManager as any).closeCurrentDatabase = async () => { closeCalls++; };
      (useTenantStore as any).getState = () => fakeStore;

      await check(
        'HIGH-06-01',
        'TenantService.initialize waits for auth readiness before inspecting the actor',
        async () => {
          resetObservations();
          actor = actorLocal;
          let resolveReady!: (status: 'authenticated') => void;
          (authService as any).waitForAuthReady = () => new Promise<'authenticated'>((resolve) => {
            resolveReady = resolve;
          });

          const initialization = tenantService.initialize();
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(localSwitchCalls, 0, 'Local initialization started before auth readiness resolved.');
          assert.equal(openCalls.length, 0, 'A database was opened before auth readiness resolved.');

          actor = cloudActor;
          resolveReady('authenticated');
          await initialization;
          assert.equal(localSwitchCalls, 0, 'Cloud identity was routed into local mode.');
          assert.equal(closeCalls, 1, 'Unverified cloud user should leave any previously open tenant database closed.');
        }
      );

      await check(
        'HIGH-06-02',
        'Authenticated Firebase user never opens user_local_default or a local database without membership',
        async () => {
          resetObservations();
          actor = cloudActor;
          (authService as any).waitForAuthReady = async () => 'authenticated';
          await tenantService.initialize();

          assert.equal(localSwitchCalls, 0, 'Authenticated Firebase user entered local mode.');
          assert.equal(openCalls.some((call) => call.id === 'local' || call.id === 'user_local_default'), false);
          assert.equal(closeCalls, 1, 'Database must remain closed until membership is verified.');
          const latestContext = contextCalls[contextCalls.length - 1] as any;
          assert.equal(latestContext?.activeOrganization, null);
          assert.equal(latestContext?.currentMembership, null);
          assert.equal(latestContext?.isLocalMode, false);
        }
      );

      await check(
        'HIGH-06-03',
        'Unauthenticated session continues to initialize the normal local-first mode',
        async () => {
          resetObservations();
          actor = actorLocal;
          (authService as any).waitForAuthReady = async () => 'unauthenticated';
          await tenantService.initialize();
          assert.equal(localSwitchCalls, 1, 'Unauthenticated user should use local mode.');
          assert.equal(closeCalls, 0);
        }
      );

      await check(
        'HIGH-06-04',
        'Auth readiness timeout returns safely and does not guess a local or cloud tenant',
        async () => {
          resetObservations();
          actor = actorLocal;
          (authService as any).waitForAuthReady = async () => 'offline';
          await tenantService.initialize();
          assert.equal(localSwitchCalls, 0, 'Timed-out auth state must not be mistaken for signed-out.');
          assert.equal(openCalls.length, 0, 'Timed-out auth state must not open a guessed database.');
          assert.equal(closeCalls, 1);

          const isolated = Object.create(AuthService.prototype) as any;
          isolated.authReadyResolved = false;
          isolated.authStatus = 'loading';
          isolated.authReadyPromise = new Promise(() => undefined);
          const timedStatus = await isolated.waitForAuthReady(5);
          assert.equal(timedStatus, auth ? 'offline' : 'unauthenticated');
        }
      );
    } finally {
      (authService as any).waitForAuthReady = originalWait;
      (authService as any).getActiveActor = originalGetActor;
      (tenantService as any).switchToLocalMode = originalSwitchLocal;
      (tenantDbManager as any).openTenantDatabase = originalOpen;
      (tenantDbManager as any).closeCurrentDatabase = originalClose;
      (useTenantStore as any).getState = originalGetState;
    }

    const passed = results.filter((result) => result.passed).length;
    return { total: results.length, passed, failed: results.length - passed, results };
  }
}
