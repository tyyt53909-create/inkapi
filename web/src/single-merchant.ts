import { createContext, useContext } from 'react';

// The Studio shell owns this boundary. Archived standalone views keep their original behavior.
export const SingleMerchantContext = createContext(false);
export const useSingleMerchant = () => useContext(SingleMerchantContext);
