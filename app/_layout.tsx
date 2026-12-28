// app/_layout.tsx
import { useEffect, useRef, useState } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { Stack } from 'expo-router';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import * as Sentry from '@sentry/react-native';
import { useFonts as useDMSans, DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold, DMSans_700Bold, DMSans_800ExtraBold } from '@expo-google-fonts/dm-sans';
import { useFonts as useFraunces, Fraunces_500Medium, Fraunces_600SemiBold, Fraunces_700Bold, Fraunces_800ExtraBold, Fraunces_900Black } from '@expo-google-fonts/fraunces';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { LanguageProvider } from '@/i18n';
import { BranchProvider } from '@/context/BranchContext';
import { CartProvider } from '@/context/CartContext';
import { ReservationProvider } from '@/context/ReservationContext';
import { OrderProvider } from '@/context/OrderContext';
import { Colors } from '@/constants/theme';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import AnimatedSplash from '@/components/AnimatedSplash';
import { registerForPushNotifications } from '@/utils/notifications';
import { registerPushToken } from '@/services/api';
import { reportAppOpen } from '@/utils/appOpen';
import * as Notifications from 'expo-notifications';

// ─── Sentry: error tracking + performance monitoring ───
// DSN is a public identifier (not a secret); env var keeps config out of source.
// In dev, Sentry is disabled so local debugging noise doesn't pollute the dashboard.
// Fallback keeps crash reporting on in EAS Update bundles (DSNs are public).
const SENTRY_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN
  || (__DEV__ ? undefined : 'https://01017b23523fdcbb6da00dcf65f51e4b@o4511183339388928.ingest.de.sentry.io/4511183371173968');
if (SENTRY_DSN) {
  Sentry.init({
    dsn: SENTRY_DSN,
    environment: process.env.EXPO_PUBLIC_ENV || 'production',
    enabled: !__DEV__,
    tracesSampleRate: 0.2,
    // Don't send personally identifiable info by default
    sendDefaultPii: false,
  });
}

SplashScreen.preventAutoHideAsync();

function AppNavigator() {
  const { user, isLoading, serverLinked } = useAuth();
  const router = useRouter();

  // The app opens on Home for everyone. Sign-in is asked for at checkout (app/cart.tsx).

  // Count this open once a day.
  useEffect(() => {
    if (isLoading) return;
    reportAppOpen(serverLinked);
    const sub = AppState.addEventListener('change', s => { if (s === 'active') reportAppOpen(serverLinked); });
    return () => sub.remove();
  }, [isLoading, serverLinked]);

  // Register the push token with the signed-in server account (needs a session).
  useEffect(() => {
    if (!user || !serverLinked) return;
    registerForPushNotifications().then(token => {
      if (token) registerPushToken(token, Platform.OS).catch(() => {});
    }).catch(() => {});
  }, [user, serverLinked]);

  // Re-register push token when app returns to foreground (tokens can change)
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (appStateRef.current.match(/inactive|background/) && next === 'active' && user && serverLinked) {
        registerForPushNotifications().then(token => {
          if (token) registerPushToken(token, Platform.OS).catch(() => {});
        }).catch(() => {});
      }
      appStateRef.current = next;
    });
    return () => sub.remove();
  }, [user, serverLinked]);

  // A promo push can name a screen (data.screen, e.g. "/rewards"); open it on tap.
  useEffect(() => {
    const open = (r: Notifications.NotificationResponse | null) => {
      const screen = r?.notification.request.content.data?.screen;
      if (typeof screen === 'string' && /^\/[a-z0-9/_-]*$/i.test(screen)) {
        setTimeout(() => router.push(screen as any), 300);
      }
    };
    Notifications.getLastNotificationResponseAsync().then(open).catch(() => {});
    const sub = Notifications.addNotificationResponseReceivedListener(open);
    return () => sub.remove();
  }, []);

  // Prevent flash of home screen while checking auth state
  if (isLoading) return null;

  return (
    <>
      <StatusBar style="dark" />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: Colors.cream },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="auth/welcome" options={{ animation: 'fade' }} />
        <Stack.Screen
          name="item/[id]"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        />
        <Stack.Screen
          name="barcode"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        />
        <Stack.Screen
          name="link-membership"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        />
        <Stack.Screen
          name="menu"
          options={{
            animation: 'slide_from_bottom',
          }}
        />
        <Stack.Screen
          name="cart"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen
          name="reservation/index"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen
          name="reservation/select-time"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen
          name="reservation/confirm"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen
          name="careers/index"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen
          name="careers/[id]"
          options={{
            animation: 'slide_from_right',
          }}
        />
        <Stack.Screen name="order/callback" options={{ animation: 'fade' }} />
        <Stack.Screen name="payment-status" options={{ animation: 'slide_from_bottom', gestureEnabled: false }} />
        <Stack.Screen name="saved-locations" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="payment-methods" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="birthday" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
        <Stack.Screen name="rewards" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="points" options={{ animation: 'slide_from_right' }} />
      </Stack>
    </>
  );
}

// AppShell renders the router + the animated splash overlay. Lives inside
// AuthProvider so the splash can read auth loading state and exit only once
// the first real route is ready to receive the user.
function AppShell() {
  const { isLoading } = useAuth();
  const [splashDone, setSplashDone] = useState(false);
  return (
    <>
      <AppNavigator />
      {!splashDone && (
        <AnimatedSplash
          isReady={!isLoading}
          onFinish={() => setSplashDone(true)}
        />
      )}
    </>
  );
}

function RootLayout() {
  const [dmLoaded, dmError] = useDMSans({
    DMSans_400Regular,
    DMSans_500Medium,
    DMSans_600SemiBold,
    DMSans_700Bold,
    DMSans_800ExtraBold,
  });
  const [frauncesLoaded, frauncesError] = useFraunces({
    Fraunces_500Medium,
    Fraunces_600SemiBold,
    Fraunces_700Bold,
    Fraunces_800ExtraBold,
    Fraunces_900Black,
  });

  // Proceed once fonts load OR fail — never block the app
  const ready = (dmLoaded || dmError) && (frauncesLoaded || frauncesError);

  // Native splash stays visible until fonts resolve (handoff is seamless:
  // AnimatedSplash calls SplashScreen.hideAsync() itself on mount).
  if (!ready) return null;

  return (
    <SafeAreaProvider>
      <LanguageProvider>
      <ErrorBoundary>
      <AuthProvider>
        <BranchProvider>
          <CartProvider>
            <ReservationProvider>
              <OrderProvider>
                <AppShell />
              </OrderProvider>
            </ReservationProvider>
          </CartProvider>
        </BranchProvider>
      </AuthProvider>
      </ErrorBoundary>
      </LanguageProvider>
    </SafeAreaProvider>
  );
}

// Wrap root with Sentry for touch tracing + navigation instrumentation
export default Sentry.wrap(RootLayout);
