const KAKAO_SDK_URL = 'https://t1.kakaocdn.net/kakao_js_sdk/2.7.9/kakao.min.js';
const KAKAO_KEY = import.meta.env.VITE_KAKAO_JS_KEY?.trim();

type KakaoSdk = {
  init(key: string): void;
  isInitialized(): boolean;
  Share: {
    sendDefault(settings: {
      objectType: 'feed';
      content: {
        title: string;
        description: string;
        imageUrl: string;
        link: { mobileWebUrl: string; webUrl: string };
      };
    }): void;
  };
};

let kakaoSdkPromise: Promise<KakaoSdk> | undefined;

export const isIosShareDevice = () =>
  /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function loadKakaoShare(): Promise<KakaoSdk> | undefined {
  if (!KAKAO_KEY) return undefined;
  const key = KAKAO_KEY;
  kakaoSdkPromise ??= new Promise<KakaoSdk>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = KAKAO_SDK_URL;
    script.integrity = 'sha384-JpLApTkB8lPskhVMhT+m5Ln8aHlnS0bsIexhaak0jOhAkMYedQoVghPfSpjNi9K1';
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      try {
        const sdk = (window as Window & { Kakao?: KakaoSdk }).Kakao;
        if (!sdk) throw new Error('카카오톡 공유 SDK를 불러오지 못했습니다');
        if (!sdk.isInitialized()) sdk.init(key);
        resolve(sdk);
      } catch (error) {
        reject(error);
      }
    };
    script.onerror = () => reject(new Error('카카오톡 공유 SDK를 불러오지 못했습니다'));
    document.head.append(script);
  });
  return kakaoSdkPromise;
}

export function buildSmsShareUrl(title: string, url: string, ios: boolean): string {
  return `sms:${ios ? '&' : '?'}body=${encodeURIComponent(`${title}\n${url}`)}`;
}
