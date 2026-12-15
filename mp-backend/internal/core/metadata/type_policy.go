package metadata

import "errors"

// Type policies have three audiences. The future type editor reads Composition.
// The object manager reads Field and its attribute roles, then applies Settings
// to the actual properties declared by the field type.
type fieldTypePolicyDocument struct {
	Composition *SettingAccess       `json:"composition"`
	Field       *fieldManagerPolicy  `json:"field"`
	Settings    *fieldPropertyPolicy `json:"settings"`
}

type fieldManagerPolicy struct {
	Visible    bool                           `json:"visible"`
	Open       bool                           `json:"open"`
	Use        *UseAccess                     `json:"use,omitempty"`
	Attributes map[string]AttributeProtection `json:"attributes,omitempty"`
}

type fieldPropertyPolicy struct {
	Default    *SettingAccess           `json:"default,omitempty"`
	Properties map[string]SettingAccess `json:"properties,omitempty"`
}

func decodeTypePolicy(doc document) (ManagerProtection, error) {
	var source fieldTypePolicyDocument
	if err := decodeSource(doc, &source); err != nil {
		return ManagerProtection{}, err
	}
	if source.Composition == nil || source.Field == nil || source.Settings == nil {
		return ManagerProtection{}, errors.New("type protection requires composition, field and settings groups")
	}
	return ManagerProtection{
		Composition: source.Composition,
		Visible:     source.Field.Visible, Open: source.Field.Open,
		Use: source.Field.Use, Attributes: source.Field.Attributes,
		SettingDefault: source.Settings.Default, Settings: source.Settings.Properties,
	}, nil
}
