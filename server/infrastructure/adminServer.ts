import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import firebaseConfigJson from '../../firebase-applet-config.json';

declare const require: ((id: string) => any) | undefined;

let adminInstance: any = null;
let appModule: any = null;
let authModule: any = null;
let firestoreModule: any = null;

let mockAdminAuth: any = null;
let mockAdminFirestore: any = null;

function getRuntimeRequire() {
  return typeof require !== 'undefined'
    ? require
    : createRequire(resolve(process.cwd(), 'package.json'));
}

export function isProductionEnvironment(): boolean {
  return typeof process !== 'undefined' && process.env.NODE_ENV === 'production';
}

export function resolveFirebaseDatabaseId(): string | undefined {
  const candidates = [
    process.env.FIREBASE_DATABASE_ID,
    process.env.VITE_FIREBASE_DATABASE_ID,
    firebaseConfigJson.firestoreDatabaseId,
  ];

  return candidates.find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )?.trim();
}

export function setAdminAuthMock(auth: any) {
  if (isProductionEnvironment()) {
    throw new Error('Security Violation: Mock Admin Auth injection is strictly forbidden in production.');
  }
  mockAdminAuth = auth;
}

export function setAdminFirestoreMock(db: any) {
  if (isProductionEnvironment()) {
    throw new Error('Security Violation: Mock Admin Firestore injection is strictly forbidden in production.');
  }
  mockAdminFirestore = db;
}

export function clearAdminMocks() {
  mockAdminAuth = null;
  mockAdminFirestore = null;
}

function getNodeAdmin() {
  if (typeof window !== 'undefined') {
    throw new Error('Firebase Admin SDK is restricted to server-side execution.');
  }

  if (!adminInstance) {
    try {
      const runtimeRequire = getRuntimeRequire();
      appModule = runtimeRequire('firebase-admin/app');
      authModule = runtimeRequire('firebase-admin/auth');
      firestoreModule = runtimeRequire('firebase-admin/firestore');
      adminInstance = { appModule, authModule, firestoreModule };
    } catch (error: any) {
      adminInstance = null;
      appModule = null;
      authModule = null;
      firestoreModule = null;
      // Log only the module-load error code/message; never expose environment values or credentials.
      const reason = error?.code ? `${error.code}: ${error.message}` : (error?.message || 'unknown error');
      if (isProductionEnvironment()) {
        throw new Error(`Firebase Admin modular modules are required in production but could not be loaded: ${reason}`);
      }
      console.warn(`[adminServer] Firebase Admin modular modules could not be loaded outside production: ${reason}`);
    }
  }

  return adminInstance;
}

export function initFirebaseAdmin() {
  if (typeof window !== 'undefined') return null;
  const isProd = isProductionEnvironment();
  const admin = getNodeAdmin();

  if (!admin) {
    if (isProd) {
      throw new Error('Firebase Admin modular modules are required in production but could not be loaded.');
    }
    if (process.env.HISABATI_ALLOW_UNINITIALIZED_ADMIN === 'true') {
      return null;
    }
    throw new Error('Firebase Admin modular modules are not available.');
  }

  try {
    const apps = appModule.getApps();
    if (apps.length === 0) {
      const serviceAccountEnv =
        process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FIREBASE_SERVICE_ACCOUNT;

      if (serviceAccountEnv) {
        const serviceAccount = JSON.parse(serviceAccountEnv);
        appModule.initializeApp({
          credential: appModule.cert(serviceAccount),
          projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id,
        });
      } else if (process.env.FIREBASE_PROJECT_ID) {
        appModule.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });
      } else {
        appModule.initializeApp();
      }
    }

    return { app: appModule.getApp(), apps: appModule.getApps() };
  } catch (error: any) {
    if (isProd) {
      throw new Error(
        'Firebase Admin SDK initialization failed in production: ' +
        (error?.message || 'unknown initialization error')
      );
    }
    console.warn('[FirebaseAdmin] Initialization failed outside production.');
    if (process.env.HISABATI_ALLOW_UNINITIALIZED_ADMIN === 'true') {
      return null;
    }
    throw new Error('Firebase Admin SDK initialization failed.');
  }
}

export function getAdminAuth() {
  if (isProductionEnvironment()) {
    if (mockAdminAuth) {
      throw new Error('Security Violation: Mock Admin Auth cannot be used in production.');
    }
    const admin = initFirebaseAdmin();
    if (!admin || !admin.apps || admin.apps.length === 0) {
      throw new Error('Firebase Admin Auth not available in production.');
    }
    try {
      return authModule.getAuth(admin.app);
    } catch (error: any) {
      throw new Error('Firebase Admin Auth initialization failed in production: ' + (error?.message || 'unknown error'));
    }
  }

  if (mockAdminAuth) return mockAdminAuth;
  const admin = initFirebaseAdmin();
  if (!admin) {
    throw new Error('Firebase Admin Auth not available.');
  }
  return authModule.getAuth(admin.app);
}

export function getAdminFirestore() {
  if (isProductionEnvironment()) {
    if (mockAdminFirestore) {
      throw new Error('Security Violation: Mock Admin Firestore cannot be used in production.');
    }
    const admin = initFirebaseAdmin();
    if (!admin || !admin.apps || admin.apps.length === 0) {
      throw new Error('Firebase Admin Firestore not available in production.');
    }
    try {
      const databaseId = resolveFirebaseDatabaseId();
      if (typeof firestoreModule?.getFirestore !== 'function') {
        throw new Error('Firebase Admin Firestore getFirestore() is unavailable.');
      }
      return databaseId && databaseId !== '(default)'
        ? firestoreModule.getFirestore(admin.app, databaseId)
        : firestoreModule.getFirestore(admin.app);
    } catch (error: any) {
      throw new Error(
        'Firebase Admin Firestore initialization failed in production: ' +
        (error?.message || 'unknown Firestore error')
      );
    }
  }

  if (mockAdminFirestore) return mockAdminFirestore;
  const admin = initFirebaseAdmin();
  if (!admin) {
    throw new Error('Firebase Admin Firestore not available.');
  }
  const databaseId = resolveFirebaseDatabaseId();
  if (typeof firestoreModule?.getFirestore !== 'function') {
    throw new Error('Firebase Admin Firestore getFirestore() is unavailable.');
  }
  return databaseId && databaseId !== '(default)'
    ? firestoreModule.getFirestore(admin.app, databaseId)
    : firestoreModule.getFirestore(admin.app);
}
