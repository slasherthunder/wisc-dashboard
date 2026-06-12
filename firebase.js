// Firebase initialization (modular SDK via CDN)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  getAuth,
  GoogleAuthProvider,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";

// 🔑 PASTE YOUR FIREBASE CONFIG HERE
// Project settings → General → Your apps → SDK setup and configuration
const firebaseConfig = {
  apiKey: "AIzaSyALygI6EweqX514dnmqgnfc9tJhdnuEGBE",
  authDomain: "dashboard-3b11e.web.app",
  projectId: "dashboard-3b11e",
  storageBucket: "dashboard-3b11e.firebasestorage.app",
  messagingSenderId: "980854758695",
  appId: "1:980854758695:web:dc8b43a9579d14f6681d02",
};

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);

// Enable Google sign-in in Firebase Console → Authentication → Sign-in method.
export function createGoogleCalendarProvider() {
  const provider = new GoogleAuthProvider();
  provider.addScope("https://www.googleapis.com/auth/calendar.readonly");
  provider.setCustomParameters({
    prompt: "consent",
    access_type: "offline",
    include_granted_scopes: "true",
  });
  return provider;
}

export const googleProvider = createGoogleCalendarProvider();

// Resolved at runtime via Identity Toolkit (same Web client Firebase Auth uses).
export const GOOGLE_WEB_CLIENT_ID =
  "980854758695-qettf6d4h8qo34vs5uf4eip8f8s1bnb3.apps.googleusercontent.com";
