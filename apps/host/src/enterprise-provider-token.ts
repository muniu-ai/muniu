// SPDX-License-Identifier: Apache-2.0
import { ProviderAssertionError, signProviderAssertion as sign, verifyProviderAssertion as verify } from '@mn/contracts';
import { EnterpriseError } from '@mn/enterprise-services';

function hostErrors<F extends (...args: any[]) => any>(operation: F): F {
  return ((...args: Parameters<F>) => {
    try { return operation(...args); }
    catch (error) {
      if (error instanceof ProviderAssertionError) throw new EnterpriseError(error.code, error.status);
      throw error;
    }
  }) as F;
}
export const signProviderAssertion = hostErrors(sign);
export const verifyProviderAssertion = hostErrors(verify);
