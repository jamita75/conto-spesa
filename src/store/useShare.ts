import * as StoreReview from 'expo-store-review';
import { useCallback } from 'react';
import { Alert, Share } from 'react-native';
import { DEFAULT_SHARE_URL, inviteMessage, savedMessage, shouldAskReview } from '../features/share/share';
import { formatEuro, type Cents } from '../lib/money';
import { useStore } from './AppStore';
import { useRemoteConfig } from './RemoteConfig';

/** Condivisione (WhatsApp & co.) e richiesta di recensione sul Play Store. */
export function useShare() {
  const { state, dispatch } = useStore();
  const { config } = useRemoteConfig();
  const url = config.shareUrl ?? DEFAULT_SHARE_URL;

  const shareInvite = useCallback(() => {
    Share.share({ message: inviteMessage(url) }).catch(() => undefined);
  }, [url]);

  /** chiamata subito dopo aver salvato una spesa: festeggia il risparmio o, al momento giusto, chiede la recensione */
  const afterSessionSaved = useCallback(
    (saved: Cents, sessionsCount: number) => {
      setTimeout(() => {
        if (saved > 0) {
          Alert.alert('🎉 Hai risparmiato ' + formatEuro(saved), 'Vuoi dirlo a un amico? Gli mandi anche l\'app.', [
            { text: 'No, grazie', style: 'cancel' },
            { text: 'Condividi', onPress: () => Share.share({ message: savedMessage(saved, url) }).catch(() => undefined) },
          ]);
          return;
        }
        if (!shouldAskReview(sessionsCount, state.reviewAskedAt)) return;
        StoreReview.isAvailableAsync()
          .then((ok) => {
            if (!ok) return;
            dispatch({ type: 'review/asked', at: new Date().toISOString() });
            return StoreReview.requestReview();
          })
          .catch(() => undefined);
      }, 600);
    },
    [url, state.reviewAskedAt, dispatch],
  );

  return { shareInvite, afterSessionSaved };
}
