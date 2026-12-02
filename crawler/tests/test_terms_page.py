import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from terms_page import is_terms_page

LEGAL = ("By using this site you agree to these Terms. This agreement is governed by the laws of Illinois. "
         "Our liability is limited; we disclaim all warranties. Disputes go to binding arbitration. "
         "You agree to indemnify us. Intellectual property remains ours. We may terminate access. ") * 6
PICKER = "Choose your country or region\nAmericas\nUnited States (English)\nCanada (English)\n" * 40

# Synthetic terms-of-sale body: 6 legal-term hits (governed by, arbitration, warranties,
# liability, jurisdiction, termination) and the two sale-phrases the crawler looks for.
SALE_FILLER = ("We ship orders within two working days and pack every item with care. "
               "Prices are shown in US dollars and include taxes where required. "
               "Please read the details below before you place an order. ")
SALE_BODY = ("These terms set out the sale of goods through our online shop. "
             "The contract is governed by the laws of Illinois. "
             "Any dispute between us goes to arbitration. "
             "We make no promises beyond the warranties stated on this page; "
             "our liability is limited to the price paid. "
             "The courts of Illinois have jurisdiction. "
             "We may end access on termination of the contract. " + SALE_FILLER * 10)

class TermsPageTest(unittest.TestCase):
    def test_region_picker_rejected(self):
        ok, _ = is_terms_page("https://www.baratza.com/choose-location", "Choose Location", "Choose your country or region", PICKER)
        self.assertFalse(ok)
    def test_named_but_not_legal_rejected(self):
        ok, why = is_terms_page("https://x.com/pages/terms", "Terms", "Terms", PICKER)
        self.assertFalse(ok); self.assertIn("legal", why)
    def test_legal_text_without_name_rejected(self):
        ok, _ = is_terms_page("https://x.com/about", "About us", "About", LEGAL)
        self.assertFalse(ok)
    def test_real_terms_page_accepted(self):
        self.assertTrue(is_terms_page("https://x.com/policies/terms-of-service", "Terms of service", "", LEGAL)[0])
        self.assertTrue(is_terms_page("https://x.com/legal", "Legal", "Terms & Conditions of Use", LEGAL)[0])
    def test_short_page_rejected(self):
        self.assertFalse(is_terms_page("https://x.com/terms", "Terms", "", LEGAL[:500])[0])
    def test_terms_of_sale_page_with_six_hits_accepted(self):
        ok, why = is_terms_page("https://www.example.com/terms", "Terms of sale", "", SALE_BODY)
        self.assertTrue(ok, why); self.assertIn("6", why)
        stripped = SALE_BODY.replace("These terms", "This page").replace("governed by", "chosen under")
        ok, why = is_terms_page("https://www.example.com/terms", "Terms of sale", "", stripped)
        self.assertFalse(ok); self.assertIn("legal-term hits", why)

if __name__ == "__main__": unittest.main()
