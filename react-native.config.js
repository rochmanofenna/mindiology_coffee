// Google Sign-In is Android-only (iOS uses Sign in with Apple), so keep its
// native code out of the iOS app entirely. The JS side is only ever loaded on
// Android (see context/AuthContext.tsx).
module.exports = {
  dependencies: {
    '@react-native-google-signin/google-signin': {
      platforms: { ios: null },
    },
  },
};
